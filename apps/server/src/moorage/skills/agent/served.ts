import {
  MoorageSkillFile,
  MoorageSkillFileChange,
  MoorageSkillNotFoundError,
  type MoorageSkillProposal,
  type MoorageSkillProposalDetail,
  MoorageSkillRetiredError,
  type MoorageSkillScope,
  MoorageSkillScopeViolationError,
  type MoorageSkillSummary,
  MoorageSkillUnavailableError,
} from "@t3tools/contracts/moorageSkills";
import { NonNegativeInt, PositiveInt } from "@t3tools/contracts/baseSchemas";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { newSkillRisks } from "@t3tools/shared/moorageSkillRisks";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { type AskingAgent, served } from "../../mainServer/Served.ts";
import * as ProductStore from "../../products/ProductStore.ts";
import * as SkillStore from "../SkillStore.ts";
import { MoorageSkillsToolkit } from "./tools.ts";

export const invalidRequest = (message: string) =>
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

export const newerVersion = (rev: number) =>
  `Version ${rev} is newer. To suggest a change, first read it with rev: ${rev}, and keep what it says.`;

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

const {
  skill_list: listTool,
  skill_propose: proposeTool,
  skill_decide: decideTool,
} = MoorageSkillsToolkit.tools;
const failure = proposeTool.failureSchema;
/** The Projects of the agent's thread, which its own server finds by the thread's folders. */
const OfThread = { projects: Schema.Array(Schema.String) };
const SkillVersion = Schema.Struct({
  rev: PositiveInt,
  headRev: PositiveInt,
  digest: Schema.String,
  description: Schema.String,
  files: Schema.Array(MoorageSkillFile),
});

/** What the skill tools need of the main server. */
export const skillsServed = Effect.gen(function* () {
  const store = yield* Effect.serviceOption(SkillStore.SkillStore);
  const products = yield* Effect.serviceOption(ProductStore.ProductStore);

  const kept = Effect.gen(function* () {
    if (Option.isNone(store)) return yield* new MoorageSkillUnavailableError({ operation: "open" });
    return store.value;
  });

  /** Which scopes a thread in these Projects may see. */
  const sight = Effect.fn("SkillTools.sight")(function* (projects: ReadonlyArray<string>) {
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
    return (scope: MoorageSkillScope): boolean => {
      if (projects.length === 0) return false;
      if (scope.kind === "shared") return true;
      return scope.kind === "product"
        ? productSlugs.has(scope.slug)
        : projects.includes(scope.slug);
    };
  });

  const seenVersion = Effect.fn("SkillTools.seenVersion")(function* ({
    projects,
    name,
    rev,
  }: {
    readonly projects: ReadonlyArray<string>;
    readonly name: string;
    readonly rev?: number | undefined;
  }) {
    const service = yield* kept;
    const sees = yield* sight(projects);
    const { skill } = yield* service.get(name);
    if (!sees(skill.scope)) return yield* new MoorageSkillNotFoundError({ skillName: name });
    if (rev === undefined && skill.retiredAt !== null)
      return yield* new MoorageSkillRetiredError({ skillName: name });
    // Off here, but what is tried in one Project is not for the others.
    const usual =
      skill.trial && !projects.includes(skill.trial.project) ? skill.trial.rev : skill.headRev;
    const revision = yield* service.getRevision({ name, rev: rev ?? usual });
    return {
      rev: revision.rev,
      headRev: skill.headRev,
      digest: revision.digest,
      description: revision.description,
      files: revision.files,
    };
  });

  /** A suggestion that waits, for the agent of the thread that made it. */
  const waitingFor = Effect.fn("SkillTools.waitingFor")(function* (
    { proposalId, decision }: { readonly proposalId: string; readonly decision: string },
    from: AskingAgent,
  ) {
    const service = yield* kept;
    const suggested = yield* service.getProposal(proposalId);
    const { actor, status } = suggested.proposal;
    // What another thread suggested, the person has not been shown here.
    if (
      actor.thread?.threadId !== from.thread.threadId ||
      actor.thread.environmentId !== from.thread.environmentId
    )
      return yield* invalidRequest(
        "Another thread made this suggestion. The person decides on it there or on the Skills page.",
      );
    if (status !== "pending") return yield* invalidRequest(`This suggestion is already ${status}.`);
    if (decision === "publish" && needsClick(suggested))
      return yield* invalidRequest(WAITS_FOR_A_CLICK);
    return suggested.proposal;
  });

  return {
    /** The skills a thread's Projects could use besides those it has. */
    others: served({
      name: "skill_others",
      input: Schema.Struct({ ...OfThread, has: Schema.Array(Schema.String) }),
      success: listTool.successSchema.fields.skills,
      failure,
      writes: false,
      run: Effect.fnUntraced(function* ({ projects, has }) {
        const service = yield* kept;
        const sees = yield* sight(projects);
        return (yield* service.list({ includeRetired: false })).skills
          .filter((skill) => !has.includes(skill.name) && sees(skill.scope))
          .map(notActive);
      }),
    }),
    /** A version the thread does not have: the one asked for, or else the newest. */
    version: served({
      name: "skill_version",
      input: Schema.Struct({
        ...OfThread,
        name: Schema.String,
        rev: Schema.optional(PositiveInt),
      }),
      success: SkillVersion,
      failure,
      writes: false,
      run: seenVersion,
    }),
    /** A file of such a version that is not text. */
    file: served({
      name: "skill_file",
      input: Schema.Struct({
        ...OfThread,
        name: Schema.String,
        rev: PositiveInt,
        digest: Schema.String,
      }),
      success: Schema.Struct({ data: Schema.Uint8ArrayFromBase64 }),
      failure,
      writes: false,
      run: Effect.fnUntraced(function* ({ digest, ...version }) {
        const { files } = yield* seenVersion(version);
        if (!files.some(({ binary }) => binary?.digest === digest))
          return yield* invalidRequest("That version has no such file.");
        return { data: yield* (yield* kept).fileContent(digest) };
      }),
    }),
    withdraw: served({
      name: "skill_withdraw",
      input: Schema.Struct({ name: Schema.String }),
      success: proposeTool.successSchema,
      failure,
      writes: true,
      run: Effect.fnUntraced(function* ({ name }, from) {
        const service = yield* kept;
        const { proposals } = yield* service.listProposals({ name, status: "pending" });
        const own = proposals.find(
          ({ actor }) =>
            actor.thread?.threadId === from.thread.threadId &&
            actor.thread.environmentId === from.thread.environmentId,
        );
        if (own === undefined)
          return yield* invalidRequest(`This thread has no waiting suggestion for '${name}'.`);
        const withdrawn = yield* service.withdrawProposal(own.id, from);
        return {
          status: "withdrawn" as const,
          proposalId: withdrawn.id,
          skillName: withdrawn.skillName,
          scope: withdrawn.scope,
          message: "Taken back. The skill did not change.",
        };
      }),
    }),
    propose: served({
      name: "skill_propose",
      input: Schema.Struct({
        ...OfThread,
        name: Schema.String,
        baseRevision: proposeTool.parametersSchema.fields.baseRevision,
        scope: proposeTool.parametersSchema.fields.scope,
        note: proposeTool.parametersSchema.fields.note,
        /** With the content of the files that the agent only named. */
        changes: Schema.Array(MoorageSkillFileChange),
      }),
      success: proposeTool.successSchema,
      failure,
      writes: true,
      run: Effect.fnUntraced(function* (
        { projects, name, baseRevision, scope, note, changes },
        from,
      ) {
        const service = yield* kept;
        const sees = yield* sight(projects);
        const suggestion = { name, changes, ...(note === undefined ? {} : { note }) };
        let waiting: MoorageSkillProposal;
        if (baseRevision !== undefined) {
          if (scope !== undefined)
            return yield* invalidRequest(
              "scope is only for a new skill. A person moves an existing one.",
            );
          const { skill } = yield* service.get(name);
          if (!sees(skill.scope)) return yield* new MoorageSkillNotFoundError({ skillName: name });
          waiting = yield* service.propose({ ...suggestion, baseRevision }, from).pipe(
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
          waiting = yield* service.propose({ ...suggestion, scope: target }, from);
        }
        return {
          status: "pending" as const,
          proposalId: waiting.id,
          skillName: waiting.skillName,
          scope: waiting.scope,
          message: needsClick(yield* service.getProposal(waiting.id))
            ? WAITS_FOR_A_CLICK
            : WAITS_FOR_A_YES,
        };
      }),
    }),
    /** How long a suggestion has waited, or why it can't be decided here. */
    waiting: served({
      name: "skill_waiting",
      input: Schema.Struct({
        proposalId: decideTool.parametersSchema.fields.proposalId,
        decision: decideTool.parametersSchema.fields.decision,
      }),
      success: Schema.Struct({ forMs: NonNegativeInt }),
      failure,
      writes: false,
      run: Effect.fnUntraced(function* (input, from) {
        const { createdAt } = yield* waitingFor(input, from);
        return { forMs: Math.max(0, (yield* Clock.currentTimeMillis) - createdAt) };
      }),
    }),
    decide: served({
      name: "skill_decide",
      input: Schema.Struct({
        proposalId: decideTool.parametersSchema.fields.proposalId,
        decision: decideTool.parametersSchema.fields.decision,
        /** The person's whole message, as the thread's own server heard it after the suggestion. */
        said: Schema.String,
      }),
      success: decideTool.successSchema,
      failure,
      writes: true,
      run: Effect.fnUntraced(function* ({ proposalId, decision, said }, from) {
        const service = yield* kept;
        const { skillName } = yield* waitingFor({ proposalId, decision }, from);
        const by: MoorageWorkActor = {
          type: "person",
          name: null,
          thread: from.thread,
        };
        const input = { proposalId, note: said.trim().slice(0, 2048).trim() };
        if (decision === "reject") {
          yield* service.rejectProposal(input, by);
          return {
            status: "rejected" as const,
            skillName,
            rev: null,
            message: "The suggestion is gone. The skill did not change.",
          };
        }
        const { skill } = yield* service.approveProposal(input, by).pipe(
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
    }),
  };
});
