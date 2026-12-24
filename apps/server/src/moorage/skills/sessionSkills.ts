import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type {
  McpProviderSessionMoorageSkills,
  McpProviderSessionTools,
} from "@t3tools/provider-core/server/mcpSession";
import { managedSkillsText } from "@t3tools/provider-core/server/moorageInstructions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { agentTools } from "../../mcp/resolveAgentTools.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as SkillMaterializer from "./SkillMaterializer.ts";
import {
  claudeSkillsNote,
  MANAGED_SKILL_PREFIX,
  skillsIndex,
  withPickedSkills,
} from "./skillsText.ts";
import * as SkillStore from "./SkillStore.ts";
import * as ThreadSkills from "./ThreadSkills.ts";

type Runtime = ProviderAdapter.ProviderAdapterSessionRuntime;
type RuntimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy;
type Skills = McpProviderSessionMoorageSkills;

/** Claude and Pi are started with the skills. Others can find them in the worktree. */
const startedWithSkills = (driver: string) => driver === "claudeAgent" || driver === "pi";

/** The Moorage Projects' skills in provider sessions: what a session manager needs to know of them. */
export const make = Effect.fnUntraced(function* (options: {
  /** Held while the thread's MCP session is replaced, so neither change undoes the other. */
  readonly withSessionLock: <A, E, R>(
    threadId: ThreadId,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
}) {
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
  const threadSkills = yield* Effect.serviceOption(ThreadSkills.ThreadSkills);
  const materializer = yield* Effect.serviceOption(SkillMaterializer.SkillMaterializer);
  const windows = (yield* HostProcess.Platform) === "win32";
  const canPropose = Option.isSome(yield* Effect.serviceOption(SkillStore.SkillStore));
  // Only a server that has skills to give, its own or a copy, puts them on disk.
  const canRead = Option.isSome(materializer);

  const current = (threadId: ThreadId) =>
    Effect.map(mcpSessions.read(threadId), (session) => session?.moorageSkills);

  const placeOf = Effect.fnUntraced(function* (
    driver: string,
    thread: Pick<OrchestrationV2AppThread, "projectId" | "worktreePath">,
  ) {
    if (startedWithSkills(driver)) return { kind: "plugin" } as const;
    if (thread.worktreePath === null || Option.isNone(projects)) return { kind: "none" } as const;
    const project = yield* projects.value
      .getById(thread.projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    // Without the project's folder nothing tells its own checkout from a thread's.
    return Option.isNone(project)
      ? ({ kind: "none" } as const)
      : ({
          kind: "worktree",
          worktree: thread.worktreePath,
          projectRoot: project.value.workspaceRoot,
        } as const);
  });

  /** The set for the thread's next turn, on disk. None when it can't be read. */
  const prepare = Effect.fn("sessionSkills.prepare")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly driver: ProviderDriverKind;
      readonly runtimePolicy: RuntimePolicy;
      readonly check: boolean;
    }) {
      if (!canRead || Option.isNone(threadSkills) || Option.isNone(materializer)) return undefined;
      const { cwd, workspace } = input.runtimePolicy;
      const thread = yield* threads.getThread(input.threadId);
      const found = yield* threadSkills.value.resolve([
        ...(cwd === null ? [] : [cwd]),
        ...(workspace?.folders ?? []).map(({ path }) => path),
      ]);
      const set = found?.set.skills ?? [];
      const skills = set.map(({ name, description, mode, scope, effectiveRev }) => ({
        name,
        description,
        mode,
        scope: scope.kind,
        rev: effectiveRev,
      }));
      const prepared = yield* materializer.value.prepare({
        skills: set,
        check: input.check,
        place: yield* placeOf(input.driver, thread),
      });
      const outOfDate = yield* threadSkills.value.outOfDate({ thread, skills });
      if (skills.length === 0 && !outOfDate.ended) return undefined;
      return { skills, ...prepared, ...outOfDate } satisfies Skills;
    },
    (effect, { threadId }) =>
      effect.pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Could not read the skills for a thread, so it keeps what it had.", {
            threadId,
            cause,
          }),
        ),
        Effect.option,
      ),
  );

  const give = (threadId: ThreadId, skills: Skills | undefined) =>
    options.withSessionLock(
      threadId,
      Effect.flatMap(mcpSessions.read(threadId), (session) =>
        session === undefined
          ? Effect.void
          : mcpSessions.set({ ...session, moorageSkills: skills }),
      ),
    );

  const withPicks = <Message extends { readonly text: string }>(
    message: Message,
    input: {
      readonly inPlugin: Skills | undefined;
      readonly now: ReadonlyArray<{ readonly name: string; readonly rev: number }>;
      readonly from?: number | undefined;
    },
  ): Message => {
    const { inPlugin, now } = input;
    const isCurrent = (name: string) =>
      inPlugin?.skills.some(
        (skill) =>
          skill.name === name &&
          now.some((other) => other.name === name && other.rev === skill.rev),
      );
    const text = withPickedSkills(message.text, {
      loaded: new Set(inPlugin?.inPlugin.filter(isCurrent)),
      from: input.from,
    });
    return text === message.text ? message : { ...message, text };
  };
  /** Only Claude has the managed skills under a name of their own. */
  const pluginOf = (runtime: Runtime, inUse: Skills | undefined) =>
    runtime.driver === "claudeAgent" ? inUse : undefined;

  return {
    capabilities: [
      ...(canRead ? (["skills"] as const) : []),
      ...(canPropose ? (["skills-propose"] as const) : []),
    ],

    /**
     * The thread's tools, with the agent's own skills hidden that one of its managed skills takes the
     * place of. Where the thread does not get that one, the agent keeps its own.
     */
    hidingOwn: Effect.fn("sessionSkills.hidingOwn")(function* (
      threadId: ThreadId,
      tools: McpProviderSessionTools,
    ) {
      if (!canRead || Option.isNone(threadSkills)) return tools;
      const hidden = yield* threadSkills.value.forThread({ threadId }).pipe(
        Effect.map(({ skills }) =>
          skills.flatMap(({ name, replacesOwn }) => (replacesOwn === true ? [name] : [])),
        ),
        // Not known for now, so what was hidden stays hidden.
        Effect.catch(() =>
          Effect.map(mcpSessions.read(threadId), (last) => last?.tools?.disabledSkills ?? []),
        ),
      );
      return hidden.length === 0
        ? tools
        : agentTools(
            tools.servers,
            [...tools.disabledSkills, ...hidden],
            tools.disabledAgentMcpServers,
          );
    }),

    /** Before a session's process starts. What it answers puts the skills on its MCP session. */
    opening: Effect.fn("sessionSkills.opening")(function* (input: {
      readonly threadId: ThreadId;
      readonly driver: ProviderDriverKind;
      readonly runtimePolicy: RuntimePolicy;
    }) {
      if (!canRead) return Effect.void;
      const next = yield* prepare({ ...input, check: true });
      return Option.isNone(next) ? Effect.void : give(input.threadId, next.value);
    }),

    /** Whether a live process has skills it reads only when it starts, and they changed since. */
    outdated: Effect.fn("sessionSkills.outdated")(function* (
      runtime: Runtime,
      input: { readonly threadId: ThreadId; readonly runtimePolicy: RuntimePolicy },
    ) {
      const { launchedMoorageSkills } = runtime;
      if (!canRead || launchedMoorageSkills === undefined) return false;
      const next = yield* prepare({ ...input, driver: runtime.driver, check: false });
      return Option.isSome(next) && next.value?.pluginDir !== launchedMoorageSkills.pluginDir;
    }),

    /** The turn with its skills: their text beside the instructions, and picks the agent understands. */
    forTurn: Effect.fn("sessionSkills.forTurn")(function* <
      Input extends Pick<
        ProviderAdapter.ProviderAdapterTurnInput,
        "threadId" | "runtimePolicy" | "inlineContextLength"
      > & { readonly message?: ProviderAdapter.ProviderAdapterTurnMessage },
    >(runtime: Runtime, input: Input): Effect.fn.Return<Input> {
      if (!canRead || Option.isNone(threadSkills)) return input;
      const read = yield* prepare({ ...input, driver: runtime.driver, check: false });
      const next = Option.isSome(read) ? read.value : yield* current(input.threadId);
      const kept = yield* runtime.keptMoorageSkills ?? Effect.succeed(null);
      const inUse = kept === null ? next : kept.skills;
      yield* give(input.threadId, inUse);
      // After a restart the thread has nothing to keep, and that does not mean that its skills ended.
      if (Option.isSome(read)) {
        yield* threadSkills.value.received(input.threadId, next?.skills ?? []);
      }
      const held = kept?.skills?.skills;
      const text =
        runtime.driver === "claudeAgent"
          ? claudeSkillsNote(
              next ?? { skills: [], ended: held !== undefined && held.length > 0, changed: [] },
              held,
            )
          : next === undefined
            ? ""
            : skillsIndex({
                ...next,
                propose: canPropose,
                windows,
              });
      const { runtimePolicy, message, inlineContextLength } = input;
      return {
        ...input,
        ...(message === undefined
          ? {}
          : {
              message: withPicks(message, {
                inPlugin: pluginOf(runtime, inUse),
                now: next?.skills ?? [],
                from: inlineContextLength,
              }),
            }),
        ...(text === ""
          ? {}
          : {
              runtimePolicy: {
                ...runtimePolicy,
                productInstructions: [
                  ...(runtimePolicy.productInstructions ?? []),
                  managedSkillsText(text),
                ],
              },
            }),
      };
    }),

    forSteer: Effect.fn("sessionSkills.forSteer")(function* (
      runtime: Runtime,
      input: ProviderAdapter.ProviderAdapterSteerInput,
    ) {
      if (Option.isNone(threadSkills) || !input.message.text.includes(MANAGED_SKILL_PREFIX)) {
        return input;
      }
      const inPlugin = pluginOf(runtime, yield* current(input.threadId));
      const now = yield* threadSkills.value.forThread({ threadId: input.threadId }).pipe(
        Effect.map(({ skills }) =>
          skills.map(({ name, effectiveRev }) => ({ name, rev: effectiveRev })),
        ),
        Effect.orElseSucceed(() => inPlugin?.skills ?? []),
      );
      return { ...input, message: withPicks(input.message, { inPlugin, now }) };
    }),
  };
});
