import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import {
  type MoorageResolvedSkill,
  type MoorageSkillFile,
  MOORAGE_SKILL_MAX_FILE_BYTES,
  MoorageSkillInvalidBundleError,
  MoorageSkillNotFoundError,
  type MoorageSkillProposal,
  type MoorageSkillProposalDetail,
  MoorageSkillRetiredError,
  type MoorageSkillScope,
  MoorageSkillScopeViolationError,
  type MoorageSkillSummary,
  MoorageSkillUnavailableError,
} from "@t3tools/contracts/moorageSkills";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { normalizeSkillPath, skillTextOf } from "@t3tools/shared/moorageSkillBundle";
import { newSkillRisks } from "@t3tools/shared/moorageSkillRisks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../../../provider/ProviderInstanceRegistry.ts";
import * as ProductStore from "../../products/ProductStore.ts";
import * as PersonWords from "../PersonWords.ts";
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

const WAITS_FOR_A_YES =
  "Waits for the person. Say in your reply what it changes and ask whether to publish it, not with a question tool. When they answer yes or no here, pass that on with skill_decide.";
const WAITS_FOR_A_CLICK =
  "It can run, download or install something, brings a file that can't be read here, or changes what agents may do, so only the person can publish it: with “Look at it” above the message box of this chat, or on the Skills page. Tell them so.";

/** Files that are only looked at. Any other that is not text could be a program under any name. */
const ONLY_SHOWN = /\.(?:png|jpe?g|gif|webp|avif|bmp|ico|heic|tiff?|woff2?|ttf|otf|eot)$/i;

/** What a typed yes is too little for: the person must have had the files on screen. */
const needsClick = ({ proposal, files, baseFiles }: MoorageSkillProposalDetail): boolean => {
  const known = new Set(baseFiles.flatMap(({ binary }) => binary?.digest ?? []));
  return (
    proposal.warnings.length > 0 ||
    files.some(
      ({ path, binary }) =>
        binary !== undefined && !known.has(binary.digest) && !ONLY_SHOWN.test(path),
    ) ||
    newSkillRisks(baseFiles, files).commands.length > 0
  );
};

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
  const checkouts = yield* Effect.serviceOption(ProjectService.ProjectService);
  const personWords = yield* Effect.serviceOption(PersonWords.PersonWords);
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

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

  /** A file the agent names instead of writing it out, only from its thread's own folder. */
  const fileOfThread = Effect.fn("SkillTools.fileOfThread")(function* (named: string) {
    const { thread } = yield* threadScope;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const shell = yield* threads
      .getThreadShell(thread.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    const project =
      shell === null || Option.isNone(checkouts)
        ? Option.none()
        : yield* checkouts.value
            .getById(shell.projectId)
            .pipe(Effect.orElseSucceed(() => Option.none()));
    const folder =
      shell?.worktreePath ?? Option.getOrUndefined(project)?.workspaceRoot ?? undefined;
    if (folder === undefined) return yield* invalidRequest("This thread has no folder of its own.");
    const read = Effect.gen(function* () {
      const root = yield* fileSystem.realPath(folder);
      const file = yield* fileSystem.realPath(path.resolve(root, named));
      const inside = path.relative(root, file);
      if (inside === "" || inside.startsWith("..") || path.isAbsolute(inside)) return null;
      const info = yield* fileSystem.stat(file);
      if (info.type !== "File") return null;
      if (info.size > BigInt(MOORAGE_SKILL_MAX_FILE_BYTES))
        return yield* new MoorageSkillInvalidBundleError({ path: named, reason: "file-too-large" });
      return yield* fileSystem.readFile(file);
    }).pipe(Effect.catchTags({ PlatformError: () => Effect.succeed(null) }));
    return (
      (yield* read) ??
      (yield* invalidRequest(`'${named}' is no file in this thread's folder, ${folder}.`))
    );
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
        if (file.binary !== undefined)
          return yield* invalidRequest(
            `${file.path} is not text (${file.binary.bytes} bytes). Read the skill without path: the file is in the folder that names.`,
          );
        const { text, executable } = file;
        return { name, rev: skill.rev, path: file.path, text, executable };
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
        if (input.changes === undefined)
          return yield* invalidRequest("Pass the changes to suggest.");
        const changes = yield* Effect.forEach(
          input.changes,
          Effect.fnUntraced(function* (change) {
            if ("copyOf" in change) {
              const { copyOf, ...rest } = change;
              const data = yield* fileOfThread(copyOf);
              const text = change.path === "SKILL.md" ? skillTextOf(data) : null;
              return text === null ? { ...rest, data } : { ...rest, text: withoutSkillNote(text) };
            }
            return change.path === "SKILL.md" && "text" in change
              ? { ...change, text: withoutSkillNote(change.text) }
              : change;
          }),
        );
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
          message: needsClick(yield* store.value.getProposal(waiting.id))
            ? WAITS_FOR_A_CLICK
            : WAITS_FOR_A_YES,
        };
      }),
    ),
    skill_decide: McpToolAccess.writesWithCapability(({ proposalId, decision, words }) =>
      Effect.gen(function* () {
        yield* McpInvocationContext.requireMcpCapability("skills-propose");
        if (Option.isNone(store)) return yield* elsewhere();
        const { environmentId, thread } = yield* threadScope;
        const { threadId } = thread;
        const suggested = yield* store.value.getProposal(proposalId);
        const { proposal } = suggested;
        const { actor, skillName, status } = proposal;
        // What another thread suggested, the person has not been shown here.
        if (actor.thread?.threadId !== threadId || actor.thread.environmentId !== environmentId)
          return yield* invalidRequest(
            "Another thread made this suggestion. The person decides on it there or on the Skills page.",
          );
        if (status !== "pending")
          return yield* invalidRequest(`This suggestion is already ${status}.`);
        if (decision === "publish" && needsClick(suggested))
          return yield* invalidRequest(WAITS_FOR_A_CLICK);
        const said = Option.isNone(personWords)
          ? null
          : yield* personWords.value.said({ threadId, words, since: proposal.createdAt });
        if (said === null)
          return yield* invalidRequest(
            "The person has not typed that sentence here since the suggestion was made. Pass their whole sentence. If there is none, say what it changes, ask in your reply and not with a question tool, and end your turn. Never answer for them.",
          );
        const by: MoorageWorkActor = {
          type: "person",
          name: null,
          thread: { environmentId, threadId },
        };
        const input = { proposalId, note: said.trim().slice(0, 2048).trim() };
        if (decision === "reject") {
          yield* store.value.rejectProposal(input, by);
          return {
            status: "rejected" as const,
            skillName,
            rev: null,
            message: "The suggestion is gone. The skill did not change.",
          };
        }
        const { skill } = yield* store.value.approveProposal(input, by).pipe(
          Effect.catchTags({
            MoorageSkillRevisionConflictError: ({ actualRevision }) =>
              Effect.fail(
                invalidRequest(
                  `${newerVersion(actualRevision)} Then show the person the new suggestion and ask again.`,
                ),
              ),
          }),
        );
        return {
          status: "published" as const,
          skillName,
          rev: skill.headRev,
          message: skill.trial
            ? `Published as version ${skill.headRev}, for now only for the Project ${skill.trial.project}.`
            : `Published as version ${skill.headRev}. Threads get it with their next message.`,
        };
      }),
    ),
  } satisfies McpToolAccess.Handlers<typeof MoorageSkillsToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(MoorageSkillsToolkit, make);
