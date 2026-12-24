import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type { McpProviderSessionMoorageSkills } from "@t3tools/provider-core/server/mcpSession";
import { managedSkillsText } from "@t3tools/provider-core/server/moorageInstructions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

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

/**
 * How an agent finds skills by itself. Claude and Pi are started with them; all others look in the
 * worktree, and read a skill with `skill_read` where they find none.
 */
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
  /** What each Pi process was started with, by session. */
  const launched = new Map<string, Skills | undefined>();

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

  /** The set for the thread's next turn, on disk. When it can't be read, the thread keeps its own. */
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
      const skills = found?.set.skills ?? [];
      const prepared = yield* materializer.value.prepare({
        skills,
        check: input.check,
        place: yield* placeOf(input.driver, thread),
      });
      const ended = yield* threadSkills.value.hasEnded({
        threadId: input.threadId,
        forkedFrom:
          thread.lineage.relationshipToParent === "fork"
            ? (thread.lineage.parentThreadId ?? undefined)
            : undefined,
        names: skills.map(({ name }) => name),
      });
      if (skills.length === 0 && !ended) return undefined;
      return {
        skills: skills.map(({ name, description, mode, effectiveRev }) => ({
          name,
          description,
          mode,
          rev: effectiveRev,
        })),
        ...prepared,
        ended,
      } satisfies Skills;
    },
    (effect, { threadId }) =>
      Effect.catch(effect, (cause) =>
        Effect.logWarning("Could not read the skills for a thread, so it keeps what it had.", {
          threadId,
          cause,
        }).pipe(Effect.andThen(current(threadId))),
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

  /** An agent finds a picked skill by itself only in the version its process runs with. */
  const translated = <Message extends { readonly text: string }>(
    runtime: Runtime,
    message: Message,
    input: {
      readonly next: ReadonlyArray<{ readonly name: string; readonly rev: number }>;
      readonly inUse: Skills | undefined;
      readonly from?: number | undefined;
    },
  ): Message => {
    const { native = [], skills = [] } =
      (runtime.driver === "pi" ? launched.get(runtime.providerSessionId) : input.inUse) ?? {};
    const same = (name: string, rev: number) =>
      native.includes(name) && skills.some((skill) => skill.name === name && skill.rev === rev);
    const text = withPickedSkills(message.text, {
      active: input.next.map(({ name }) => name),
      native: input.next.flatMap(({ name, rev }) => (same(name, rev) ? [name] : [])),
      plugin: runtime.driver === "claudeAgent",
      from: input.from,
    });
    return text === message.text ? message : { ...message, text };
  };

  return {
    capabilities: [
      ...(canRead ? (["skills"] as const) : []),
      ...(canPropose ? (["skills-propose"] as const) : []),
    ],

    /** Before a session's process starts. What it answers puts the skills on its MCP session. */
    opening: Effect.fn("sessionSkills.opening")(function* (input: {
      readonly threadId: ThreadId;
      readonly providerSessionId: string;
      readonly driver: ProviderDriverKind;
      readonly runtimePolicy: RuntimePolicy;
    }) {
      if (!canRead) return Effect.void;
      const skills = yield* prepare({ ...input, check: true });
      if (input.driver === "pi") launched.set(input.providerSessionId, skills);
      return give(input.threadId, skills);
    }),

    /** Whether a live process has skills it reads only when it starts, and they changed since. */
    outdated: Effect.fn("sessionSkills.outdated")(function* (
      runtime: Runtime,
      input: { readonly threadId: ThreadId; readonly runtimePolicy: RuntimePolicy },
    ) {
      if (!canRead || runtime.driver !== "pi") return false;
      const next = yield* prepare({ ...input, driver: runtime.driver, check: false });
      return next?.pluginDir !== launched.get(runtime.providerSessionId)?.pluginDir;
    }),

    /** The turn with its skills: their text beside the instructions, and picks the agent understands. */
    forTurn: Effect.fn("sessionSkills.forTurn")(function* <
      Input extends Pick<
        ProviderAdapter.ProviderAdapterTurnInput,
        "threadId" | "runtimePolicy" | "inlineContextLength"
      > & { readonly message?: ProviderAdapter.ProviderAdapterTurnMessage },
    >(runtime: Runtime, input: Input): Effect.fn.Return<Input> {
      if (!canRead || Option.isNone(threadSkills)) return input;
      const next = yield* prepare({ ...input, driver: runtime.driver, check: false });
      const kept = yield* runtime.keptMoorageSkills ?? Effect.succeed(null);
      const skills = kept === null ? next : kept.skills;
      yield* give(input.threadId, skills);
      yield* threadSkills.value.received(input.threadId, skills?.skills ?? []);
      const text =
        skills === undefined
          ? ""
          : runtime.driver === "claudeAgent"
            ? claudeSkillsNote(skills)
            : skillsIndex({
                ...skills,
                propose: canPropose,
                toolSearch: runtime.driver === "pi",
                windows,
              });
      const { runtimePolicy, message, inlineContextLength } = input;
      return {
        ...input,
        ...(message === undefined
          ? {}
          : {
              message: translated(runtime, message, {
                next: next?.skills ?? [],
                inUse: skills,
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
      const inUse = yield* current(input.threadId);
      const next = yield* threadSkills.value.forThread({ threadId: input.threadId }).pipe(
        Effect.map(({ skills }) =>
          skills.map(({ name, effectiveRev }) => ({ name, rev: effectiveRev })),
        ),
        Effect.orElseSucceed(() => inUse?.skills ?? []),
      );
      return { ...input, message: translated(runtime, input.message, { next, inUse }) };
    }),
  };
});
