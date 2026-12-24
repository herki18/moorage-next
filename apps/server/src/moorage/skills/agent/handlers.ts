import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import {
  type MoorageResolvedSkill,
  type MoorageSkillFile,
  MoorageSkillInvalidBundleError,
  MoorageSkillNotFoundError,
  type MoorageSkillProposal,
  MoorageSkillRetiredError,
  type MoorageSkillScope,
  MoorageSkillScopeViolationError,
  type MoorageSkillSummary,
  MoorageSkillUnavailableError,
} from "@t3tools/contracts/moorageSkills";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { normalizeSkillPath } from "@t3tools/shared/moorageSkillBundle";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderInstanceRegistry from "../../../provider/ProviderInstanceRegistry.ts";
import * as ProductStore from "../../products/ProductStore.ts";
import * as SkillMaterializer from "../SkillMaterializer.ts";
import * as SkillSource from "../SkillSource.ts";
import * as SkillStore from "../SkillStore.ts";
import { skillNote, withoutSkillNote } from "../skillsText.ts";
import * as ThreadSkills from "../ThreadSkills.ts";
import { MoorageSkillsToolkit } from "./tools.ts";

const NAME_MAX = 120;

const agentActor = (input: {
  readonly agent: string;
  readonly client: string;
  readonly threadTitle: string | undefined;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): MoorageWorkActor => {
  const title = input.threadTitle?.trim();
  const named = title ? `${input.agent} in “${title}”` : input.agent;
  return {
    type: "agent",
    name: named.length <= NAME_MAX ? named : `${named.slice(0, NAME_MAX - 2)}…”`,
    client: input.client.slice(0, NAME_MAX),
    thread: { environmentId: input.environmentId, threadId: input.threadId },
  };
};

const bareName = (name: string) => name.replace(/^\$?moorage:/, "");

const elsewhere = () => new MoorageSkillUnavailableError({ operation: "elsewhere" });
const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const newerVersion = (rev: number) =>
  `Version ${rev} is newer. To suggest a change, first read it with rev: ${rev}, and keep what it says.`;

const listed = (skill: MoorageResolvedSkill) => ({
  name: skill.name,
  scope: skill.scope,
  mode: skill.mode,
  effectiveRev: skill.effectiveRev,
  headRev: skill.headRev,
  stalePin: skill.stalePin,
  hasScripts: skill.hasScripts,
  description: skill.description,
});

const notActive = (skill: MoorageSkillSummary) => ({
  name: skill.name,
  scope: skill.scope,
  mode: "off" as const,
  effectiveRev: null,
  headRev: skill.headRev,
  stalePin: false,
  hasScripts: skill.hasScripts,
  description: skill.description,
});

const make = Effect.gen(function* () {
  // Each is missing where this server has nothing of the kind: a copy has no store.
  const store = yield* Effect.serviceOption(SkillStore.SkillStore);
  const source = yield* Effect.serviceOption(SkillSource.SkillSource);
  const threadSkills = yield* Effect.serviceOption(ThreadSkills.ThreadSkills);
  const materializer = yield* Effect.serviceOption(SkillMaterializer.SkillMaterializer);
  const products = yield* Effect.serviceOption(ProductStore.ProductStore);
  const providers = yield* Effect.serviceOption(ProviderInstanceRegistry.ProviderInstanceRegistry);

  const threadScope = McpInvocationContext.McpInvocationContext.pipe(
    Effect.flatMap((invocation) => McpInvocationContext.requireThreadScope(invocation, "Skills")),
  );

  const caller = Effect.fn("SkillTools.caller")(function* () {
    const { environmentId, thread } = yield* threadScope;
    const { threadId, providerInstanceId } = thread;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
    const instance = Option.isNone(providers)
      ? undefined
      : yield* providers.value.getInstance(providerInstanceId);
    const agent =
      instance?.displayName ||
      (instance === undefined ? undefined : PROVIDER_DISPLAY_NAMES[instance.driverKind]) ||
      providerInstanceId;
    return agentActor({
      agent,
      client: providerInstanceId,
      threadTitle: shell?.title,
      environmentId,
      threadId,
    });
  });

  /** What the thread has, and which scopes it may see besides. */
  const current = Effect.fn("SkillTools.current")(function* () {
    const { thread } = yield* threadScope;
    if (Option.isNone(threadSkills)) return yield* elsewhere();
    const { projects, skills } = yield* threadSkills.value.forThread({ threadId: thread.threadId });
    const catalog = Option.isNone(products)
      ? []
      : (yield* products.value.list.pipe(
          Effect.tapError((cause) => Effect.logWarning("Could not list Products.", { cause })),
          Effect.mapError(() => new MoorageSkillUnavailableError({ operation: "query" })),
        )).products;
    const productSlugs = new Set<string>(
      catalog
        .filter((product) => product.projects.some(({ slug }) => projects.includes(slug)))
        .map((product) => product.slug),
    );
    const sees = (scope: MoorageSkillScope): boolean => {
      if (projects.length === 0) return false;
      if (scope.kind === "shared") return true;
      return scope.kind === "product"
        ? productSlugs.has(scope.slug)
        : projects.includes(scope.slug);
    };
    return { projects, skills, sees };
  });

  /** The version asked for, or the one the thread has, or else the newest. */
  const version = Effect.fn("SkillTools.version")(function* (name: string, rev?: number) {
    const { projects, skills, sees } = yield* current();
    const active = skills.find((skill) => skill.name === name);
    if (active !== undefined && (rev === undefined || rev === active.effectiveRev)) {
      if (Option.isNone(source)) return yield* elsewhere();
      return {
        rev: active.effectiveRev,
        headRev: active.headRev,
        digest: active.digest,
        description: active.description,
        files: yield* source.value.files(active),
      };
    }
    if (Option.isNone(store))
      return yield* active === undefined
        ? new MoorageSkillNotFoundError({ skillName: name })
        : elsewhere();
    const { skill } = yield* store.value.get(name);
    if (!sees(skill.scope)) return yield* new MoorageSkillNotFoundError({ skillName: name });
    if (rev === undefined && skill.retiredAt !== null)
      return yield* new MoorageSkillRetiredError({ skillName: name });
    // Off here, but what is tried in one Project is not for the others.
    const usual =
      skill.trial && !projects.includes(skill.trial.project) ? skill.trial.rev : skill.headRev;
    const revision = yield* store.value.getRevision({ name, rev: rev ?? usual });
    return { ...revision, headRev: skill.headRev };
  });

  const folderOf = (skill: {
    readonly digest: string;
    readonly files: ReadonlyArray<MoorageSkillFile>;
  }) =>
    Option.isNone(materializer)
      ? Effect.succeed(null)
      : materializer.value.bundleFolder(skill).pipe(Effect.orElseSucceed(() => null));

  return {
    skill_list: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        yield* McpInvocationContext.requireMcpCapability("skills");
        const { projects, skills, sees } = yield* current();
        const has = new Set<string>(skills.map((skill) => skill.name));
        const others =
          input.all === true && Option.isSome(store)
            ? (yield* store.value.list({ includeRetired: false })).skills.filter(
                (skill) => !has.has(skill.name) && sees(skill.scope),
              )
            : [];
        const query = input.query?.toLowerCase() ?? "";
        return {
          projects,
          skills: [...skills.map(listed), ...others.map(notActive)].filter((skill) =>
            `${skill.name}\n${skill.description}`.toLowerCase().includes(query),
          ),
        };
      }),
    ),
    skill_read: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        yield* McpInvocationContext.requireMcpCapability("skills");
        const name = bareName(input.name);
        const skill = yield* version(name, input.rev);
        if (input.path === undefined) {
          return {
            name,
            rev: skill.rev,
            description: skill.description,
            ...(skill.headRev > skill.rev ? { newer: newerVersion(skill.headRev) } : {}),
            folder: yield* folderOf(skill),
            files: skill.files.map(({ path, executable }) => ({ path, executable })),
            skillMd: skill.files.find((file) => file.path === "SKILL.md")?.text ?? "",
            note: skillNote(Option.isSome(store)),
          };
        }
        const path = normalizeSkillPath(input.path);
        const file = skill.files.find((entry) => entry.path === path);
        if (file === undefined)
          return yield* new MoorageSkillInvalidBundleError({
            path: input.path,
            reason: path === null ? "invalid-path" : "file-not-found",
          });
        return { name, rev: skill.rev, ...file };
      }),
    ),
    skill_propose: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        yield* McpInvocationContext.requireMcpCapability("skills-propose");
        if (Option.isNone(store)) return yield* elsewhere();
        const actor = yield* caller();
        const name = bareName(input.name);

        if (input.withdraw === true) {
          if (input.changes !== undefined)
            return yield* invalidRequest("Pass either withdraw or changes, not both.");
          const { thread } = yield* threadScope;
          const { proposals } = yield* store.value.listProposals({ name, status: "pending" });
          const own = proposals.find(
            (proposal) => proposal.actor.thread?.threadId === thread.threadId,
          );
          if (own === undefined)
            return yield* invalidRequest(`This thread has no waiting suggestion for '${name}'.`);
          const withdrawn = yield* store.value.withdrawProposal(own.id, actor);
          return {
            status: "withdrawn" as const,
            proposalId: withdrawn.id,
            skillName: withdrawn.skillName,
            scope: withdrawn.scope,
            message: "Taken back. The skill did not change.",
          };
        }

        const { baseRevision, scope, note } = input;
        const changes = input.changes?.map((change) =>
          change.path === "SKILL.md" && "text" in change
            ? { ...change, text: withoutSkillNote(change.text) }
            : change,
        );
        if (changes === undefined) return yield* invalidRequest("Pass the changes to suggest.");
        const { projects, sees } = yield* current();
        const suggestion = { name, changes, ...(note === undefined ? {} : { note }) };
        const propose = store.value.propose;
        let waiting: MoorageSkillProposal;
        if (baseRevision !== undefined) {
          if (scope !== undefined)
            return yield* invalidRequest(
              "scope is only for a new skill. A person moves an existing one.",
            );
          const { skill } = yield* store.value.get(name);
          if (!sees(skill.scope)) return yield* new MoorageSkillNotFoundError({ skillName: name });
          waiting = yield* propose({ ...suggestion, baseRevision }, actor).pipe(
            Effect.catchTags({
              MoorageSkillRevisionConflictError: ({ actualRevision }) =>
                Effect.fail(invalidRequest(newerVersion(actualRevision))),
            }),
          );
        } else {
          const [project] = projects;
          if (project === undefined)
            return yield* invalidRequest(
              "This thread's repository is no registered Project, so it can't suggest skills.",
            );
          const target = scope ?? { kind: "project" as const, slug: project };
          if (!sees(target))
            return yield* new MoorageSkillScopeViolationError({
              skillName: name,
              reason: target.kind === "product" ? "product-missing" : "project-missing",
            });
          waiting = yield* propose({ ...suggestion, scope: target }, actor);
        }
        return {
          status: "pending" as const,
          proposalId: waiting.id,
          skillName: waiting.skillName,
          scope: waiting.scope,
          message: "Waits for a person to approve it. No thread gets it before that.",
        };
      }),
    ),
  } satisfies McpToolAccess.Handlers<typeof MoorageSkillsToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(MoorageSkillsToolkit, make);
