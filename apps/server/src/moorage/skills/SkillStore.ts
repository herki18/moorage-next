import {
  type MoorageBrokenSkillPin,
  type MoorageResolvedSkill,
  type MoorageResolvedSkillSet,
  type MoorageSkillActivationMode,
  MoorageSkillBinary,
  type MoorageSkillBinding,
  type MoorageSkillBindingTarget,
  type MoorageSkillCreateInput,
  type MoorageSkillDetail,
  type MoorageSkillFile,
  type MoorageSkillFileChange,
  type MoorageSkillFileInput,
  MoorageSkillInvalidBundleError,
  type MoorageSkillLifecycleInput,
  MoorageSkillNameTakenError,
  MoorageSkillNotFoundError,
  MoorageSkillNotice,
  type MoorageSkillProposal,
  type MoorageSkillProposalApproveResult,
  type MoorageSkillProposalDecisionInput,
  type MoorageSkillProposalDetail,
  MoorageSkillProposalNotFoundError,
  type MoorageSkillProposalsList,
  type MoorageSkillProposalsListInput,
  type MoorageSkillProposalStatus,
  MoorageSkillProposalWarning,
  type MoorageSkillPublishInput,
  type MoorageSkillPublishResult,
  type MoorageSkillResetBindingInput,
  MoorageSkillRetiredError,
  MoorageSkillRevisionConflictError,
  type MoorageSkillRevisionDetail,
  type MoorageSkillRevisionSummary,
  type MoorageSkillScope,
  MoorageSkillScopeViolationError,
  type MoorageSkillSetBindingInput,
  type MoorageSkillSetReplacesOwnInput,
  type MoorageSkillSetScopeInput,
  MoorageSkillSource,
  type MoorageSkillSummary,
  MoorageSkillUnavailableError,
  type MoorageSkillsChange,
  type MoorageSkillsList,
  type MoorageSkillsListInput,
} from "@t3tools/contracts/moorageSkills";
import { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlError from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";

import { onListsReplaced } from "../backups/listsReplaced.ts";
import * as ProductStore from "../products/ProductStore.ts";
import {
  applyBundleChanges,
  computeResolvedSetDigest,
  proposalWarnings,
  skillFileOf,
  type SkillFileWithContent,
  validateSkillBundle,
  type ValidatedSkillBundle,
} from "./bundleValidation.ts";
import * as SkillsDatabase from "./SkillsDatabase.ts";

export type SkillChangeError =
  | MoorageSkillNotFoundError
  | MoorageSkillProposalNotFoundError
  | MoorageSkillNameTakenError
  | MoorageSkillRevisionConflictError
  | MoorageSkillInvalidBundleError
  | MoorageSkillScopeViolationError
  | MoorageSkillRetiredError
  | MoorageSkillUnavailableError;

/** With `baseRevision` a change to that version, which must be in use; with `scope` a new skill. */
export type SkillProposeInput = {
  readonly name: string;
  readonly changes: ReadonlyArray<MoorageSkillFileChange>;
  readonly note?: string | undefined;
} & (
  | { readonly baseRevision: number; readonly scope?: undefined }
  | { readonly baseRevision?: undefined; readonly scope: MoorageSkillScope }
);

export interface SkillCreateInput extends Omit<MoorageSkillCreateInput, "files"> {
  readonly files: ReadonlyArray<MoorageSkillFileInput | SkillFileWithContent>;
  /** Where it was added from; its first version is the one taken there. */
  readonly source?: Omit<MoorageSkillSource, "takenRev"> | undefined;
}

export interface SkillProposeFromSourceInput {
  readonly name: string;
  /** All files of the newer version. */
  readonly files: ReadonlyArray<SkillFileWithContent>;
  readonly commit: string;
  readonly changedHere: boolean;
  /** The version `changedHere` was decided for. */
  readonly expectedHeadRev: number;
  readonly note?: string | undefined;
}

/**
 * Skills with their versions, where they are on, and what is suggested for them. Agents can only
 * suggest: that is refused here, so no transport can go around it.
 */
export class SkillStore extends Context.Service<
  SkillStore,
  {
    readonly list: (
      input?: MoorageSkillsListInput,
    ) => Effect.Effect<MoorageSkillsList, MoorageSkillUnavailableError>;
    /** How many skills are kept here, retired ones too. */
    readonly size: Effect.Effect<number, MoorageSkillUnavailableError>;
    /** The state on subscribing, then one event after each change. */
    readonly changes: Stream.Stream<MoorageSkillsChange, MoorageSkillUnavailableError>;
    /** With the proposals still waiting, without their files. */
    readonly get: (
      name: string,
    ) => Effect.Effect<
      MoorageSkillDetail,
      MoorageSkillNotFoundError | MoorageSkillUnavailableError
    >;
    readonly getRevision: (input: {
      readonly name: string;
      readonly rev: number;
    }) => Effect.Effect<
      MoorageSkillRevisionDetail,
      MoorageSkillNotFoundError | MoorageSkillScopeViolationError | MoorageSkillUnavailableError
    >;
    /** A file that is not text, from any version or waiting suggestion. */
    readonly fileContent: (
      digest: string,
    ) => Effect.Effect<Uint8Array, MoorageSkillInvalidBundleError | MoorageSkillUnavailableError>;
    readonly create: (
      input: MoorageSkillCreateInput,
      by: MoorageWorkActor,
    ) => Effect.Effect<MoorageSkillSummary, SkillChangeError>;
    /** All of them or none. */
    readonly createMany: (
      inputs: ReadonlyArray<SkillCreateInput>,
      by: MoorageWorkActor,
    ) => Effect.Effect<ReadonlyArray<MoorageSkillSummary>, SkillChangeError>;
    readonly publish: (
      input: MoorageSkillPublishInput,
      by: MoorageWorkActor,
    ) => Effect.Effect<MoorageSkillPublishResult, SkillChangeError>;
    /** Gives the newest version to everybody, where it was only for one Project. */
    readonly endTrial: (
      input: MoorageSkillLifecycleInput,
      by: MoorageWorkActor,
    ) => Effect.Effect<MoorageSkillSummary, SkillChangeError>;
    /** Whether agents see a skill of their own with this name where they get this one. */
    readonly setReplacesOwn: (
      input: MoorageSkillSetReplacesOwnInput,
      by: MoorageWorkActor,
    ) => Effect.Effect<MoorageSkillSummary, SkillChangeError>;
    /**
     * Taking a fixed place to the newest version removes its setting when that makes it the same as
     * the place above, which it then follows again.
     */
    readonly setBinding: (
      input: MoorageSkillSetBindingInput,
      by: MoorageWorkActor,
    ) => Effect.Effect<MoorageSkillSummary, SkillChangeError>;
    readonly resetBinding: (
      input: MoorageSkillResetBindingInput,
      by: MoorageWorkActor,
    ) => Effect.Effect<MoorageSkillSummary, SkillChangeError>;
    readonly setScope: (
      input: MoorageSkillSetScopeInput,
      by: MoorageWorkActor,
    ) => Effect.Effect<MoorageSkillSummary, SkillChangeError>;
    readonly retire: (
      input: MoorageSkillLifecycleInput,
      by: MoorageWorkActor,
    ) => Effect.Effect<MoorageSkillSummary, SkillChangeError>;
    readonly unretire: (
      input: MoorageSkillLifecycleInput,
      by: MoorageWorkActor,
    ) => Effect.Effect<MoorageSkillSummary, SkillChangeError>;
    /** Always waits for a person, and takes the place of the same thread's older one. */
    readonly propose: (
      input: SkillProposeInput,
      by: MoorageWorkActor,
    ) => Effect.Effect<MoorageSkillProposal, SkillChangeError>;
    /**
     * A newer version from where the skill was added. Null when it brings nothing new: its files are
     * the version in use, or still the version taken before. Then only the commit moves on.
     */
    readonly proposeFromSource: (
      input: SkillProposeFromSourceInput,
      by: MoorageWorkActor,
    ) => Effect.Effect<MoorageSkillProposal | null, SkillChangeError>;
    readonly listProposals: (
      input?: MoorageSkillProposalsListInput,
    ) => Effect.Effect<MoorageSkillProposalsList, MoorageSkillUnavailableError>;
    readonly getProposal: (
      proposalId: string,
    ) => Effect.Effect<
      MoorageSkillProposalDetail,
      MoorageSkillProposalNotFoundError | MoorageSkillUnavailableError
    >;
    readonly approveProposal: (
      input: MoorageSkillProposalDecisionInput,
      by: MoorageWorkActor,
    ) => Effect.Effect<MoorageSkillProposalApproveResult, SkillChangeError>;
    readonly rejectProposal: (
      input: MoorageSkillProposalDecisionInput,
      by: MoorageWorkActor,
    ) => Effect.Effect<MoorageSkillProposal, SkillChangeError>;
    /** Only by the thread that made it. */
    readonly withdrawProposal: (
      proposalId: string,
      by: MoorageWorkActor,
    ) => Effect.Effect<MoorageSkillProposal, SkillChangeError>;
    /** Read at every turn, so it reads only the versions in use. */
    readonly resolveForProject: (
      projectSlug: string,
    ) => Effect.Effect<MoorageResolvedSkillSet, MoorageSkillUnavailableError>;
  }
>()("t3/moorage/skills/SkillStore") {}

const codec = <
  S extends Schema.Top & { readonly DecodingServices: never; readonly EncodingServices: never },
>(
  schema: S,
) => {
  const json = Schema.fromJsonString(schema);
  return { write: Schema.encodeSync(json), read: Schema.decodeSync(json) };
};

const ActorJson = codec(MoorageWorkActor);
const NoticesJson = codec(Schema.Array(MoorageSkillNotice));
const WarningsJson = codec(Schema.Array(MoorageSkillProposalWarning));
const SourceJson = codec(MoorageSkillSource);
const FilesJson = codec(
  Schema.Array(
    Schema.Struct({
      path: Schema.String,
      text: Schema.String,
      executable: Schema.Boolean,
      binary: Schema.optionalKey(MoorageSkillBinary),
    }),
  ),
);
// Windows PowerShell reads a script without its byte order mark in the wrong encoding.
const textDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** For one skill, and for one thread over all of them. */
const MAX_WAITING = 20;

type ScopeKind = MoorageSkillScope["kind"];
type TargetKind = MoorageSkillBindingTarget["kind"];

interface SkillRow {
  readonly name: string;
  readonly scope_kind: ScopeKind;
  readonly scope_slug: string;
  readonly description: string;
  readonly head_rev: number;
  readonly head_digest: string;
  readonly revision: number;
  readonly retired_at: number | null;
  readonly source_json: string | null;
  /** Null together with `trial_rev`. */
  readonly trial_project: string | null;
  readonly trial_rev: number | null;
  readonly replaces_own: number;
  readonly created_at: number;
  readonly updated_at: number;
}

interface SummaryRow extends SkillRow {
  readonly file_count: number;
  readonly total_bytes: number;
  readonly has_scripts: number;
  readonly notices_json: string;
  readonly waiting: number;
}

interface RevisionRow {
  readonly rev: number;
  readonly digest: string;
  readonly description: string;
  readonly file_count: number;
  readonly total_bytes: number;
  readonly has_scripts: number;
  readonly notices_json: string;
  readonly actor_json: string;
  readonly note: string;
  readonly created_at: number;
  readonly reviewed_at: number | null;
  readonly reviewed_by_json: string | null;
  /** Read only with the whole history. */
  readonly review_note?: string | null;
}

interface BindingRow {
  readonly skill_name: string;
  readonly target_kind: TargetKind;
  readonly target_slug: string;
  readonly mode: MoorageSkillActivationMode;
  readonly pinned_rev: number | null;
  readonly revision: number;
  readonly updated_at: number;
}

interface ProposalRow {
  readonly id: string;
  readonly skill_name: string;
  readonly is_new: number;
  readonly base_revision: number | null;
  readonly scope_kind: ScopeKind;
  readonly scope_slug: string;
  readonly description: string;
  readonly note: string;
  readonly digest: string;
  readonly notices_json: string;
  readonly warnings_json: string;
  readonly source_commit: string | null;
  readonly changed_here: number;
  readonly actor_json: string;
  readonly status: MoorageSkillProposalStatus;
  readonly created_at: number;
  readonly resolved_at: number | null;
  readonly resolved_by_json: string | null;
  readonly resolution_note: string;
  readonly published_rev: number | null;
}

interface ResolvedRow {
  readonly name: string;
  readonly scope_kind: ScopeKind;
  readonly scope_slug: string;
  readonly head_rev: number;
  readonly retired_at: number | null;
  readonly replaces_own: number;
  readonly target_kind: TargetKind;
  readonly target_slug: string;
  readonly mode: MoorageSkillActivationMode;
  readonly pinned_rev: number | null;
  readonly rev: number;
  readonly digest: string;
  readonly description: string;
  readonly has_scripts: number;
}

interface ProductHierarchy {
  readonly hasStore: boolean;
  readonly products: ReadonlySet<string>;
  readonly projectToProduct: ReadonlyMap<string, string>;
}

const scopeFromRow = (kind: ScopeKind, slug: string): MoorageSkillScope =>
  kind === "shared" ? { kind: "shared" } : { kind, slug };

const scopeColumns = (scope: MoorageSkillScope) => ({
  scope_kind: scope.kind,
  scope_slug: scope.kind === "shared" ? "" : scope.slug,
});

const targetFromRow = (kind: TargetKind, slug: string): MoorageSkillBindingTarget =>
  kind === "everywhere" ? { kind: "everywhere" } : { kind, slug };

const targetColumns = (target: MoorageSkillBindingTarget) => ({
  target_kind: target.kind,
  target_slug: target.kind === "everywhere" ? "" : target.slug,
});

const defaultTargetForScope = (scope: MoorageSkillScope): MoorageSkillBindingTarget =>
  scope.kind === "shared" ? { kind: "everywhere" } : scope;

const bindingOf = (row: BindingRow): MoorageSkillBinding => ({
  target: targetFromRow(row.target_kind, row.target_slug),
  mode: row.mode,
  pinnedRev: row.pinned_rev,
  revision: row.revision,
  updatedAt: row.updated_at,
});

const summaryOf = (
  row: SummaryRow,
  bindings: ReadonlyArray<MoorageSkillBinding>,
): MoorageSkillSummary => ({
  name: row.name,
  description: row.description,
  scope: scopeFromRow(row.scope_kind, row.scope_slug),
  headRev: row.head_rev,
  headDigest: row.head_digest,
  revision: row.revision,
  fileCount: row.file_count,
  totalBytes: row.total_bytes,
  hasScripts: row.has_scripts === 1,
  retiredAt: row.retired_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  bindings,
  pendingProposalCount: row.waiting,
  notices: NoticesJson.read(row.notices_json),
  source: row.source_json === null ? null : SourceJson.read(row.source_json),
  trial:
    row.trial_project === null || row.trial_rev === null
      ? null
      : { project: row.trial_project, rev: row.trial_rev },
  replacesOwn: row.replaces_own === 1,
});

const revisionSummaryOf = (row: RevisionRow): MoorageSkillRevisionSummary => ({
  rev: row.rev,
  digest: row.digest,
  description: row.description,
  fileCount: row.file_count,
  totalBytes: row.total_bytes,
  hasScripts: row.has_scripts === 1,
  actor: ActorJson.read(row.actor_json),
  note: row.note,
  createdAt: row.created_at,
  reviewedAt: row.reviewed_at,
  reviewedBy: row.reviewed_by_json === null ? null : ActorJson.read(row.reviewed_by_json),
  ...(row.review_note ? { reviewNote: row.review_note } : {}),
});

const proposalOf = (row: ProposalRow): MoorageSkillProposal => ({
  id: row.id,
  skillName: row.skill_name,
  isNew: row.is_new === 1,
  baseRevision: row.base_revision,
  scope: scopeFromRow(row.scope_kind, row.scope_slug),
  description: row.description,
  note: row.note,
  digest: row.digest,
  notices: NoticesJson.read(row.notices_json),
  warnings: WarningsJson.read(row.warnings_json),
  actor: ActorJson.read(row.actor_json),
  fromSource:
    row.source_commit === null
      ? null
      : { commit: row.source_commit, changedHere: row.changed_here === 1 },
  status: row.status,
  createdAt: row.created_at,
  resolvedAt: row.resolved_at,
  resolvedBy: row.resolved_by_json === null ? null : ActorJson.read(row.resolved_by_json),
  resolutionNote: row.resolution_note,
  publishedRev: row.published_rev,
});

const targetFitsScope = (
  target: MoorageSkillBindingTarget,
  scope: MoorageSkillScope,
  hierarchy: ProductHierarchy,
): boolean => {
  if (scope.kind === "shared") return true;
  if (scope.kind === "product") {
    if (target.kind === "everywhere") return false;
    if (target.kind === "product") return target.slug === scope.slug;
    const ownerProduct = hierarchy.projectToProduct.get(target.slug);
    return ownerProduct === undefined ? !hierarchy.hasStore : ownerProduct === scope.slug;
  }
  return target.kind === "project" && target.slug === scope.slug;
};

const make = Effect.gen(function* () {
  const { sql } = yield* SkillsDatabase.SkillsDatabase;
  const productStoreOption = yield* Effect.serviceOption(ProductStore.ProductStore);
  const random = yield* SecureRandom.SecureRandom;
  // Sliding: an app that reads slowly needs only the newest revision counter.
  const changed = yield* Effect.acquireRelease(
    PubSub.sliding<MoorageSkillsChange>(1),
    PubSub.shutdown,
  );

  const unavailable = (cause: unknown) =>
    Effect.logWarning("Moorage skills query failed", { cause }).pipe(
      Effect.andThen(Effect.fail(new MoorageSkillUnavailableError({ operation: "query" }))),
    );

  const mapSqlErrors = <A, E, R>(effect: Effect.Effect<A, E | SqlError.SqlError, R>) =>
    effect.pipe(
      Effect.catchIf(
        (error): error is SqlError.SqlError => SqlError.isSqlError(error),
        (cause) => unavailable(cause),
      ),
    );

  // Failing here matters: with no Products, what is off or pinned for one would be given anyway.
  const loadHierarchy = Effect.fnUntraced(function* () {
    const products = new Set<string>();
    const projectToProduct = new Map<string, string>();
    if (Option.isNone(productStoreOption)) return { hasStore: false, products, projectToProduct };
    const list = yield* productStoreOption.value.list.pipe(Effect.catch(unavailable));
    for (const product of list.products) {
      products.add(product.slug);
      for (const project of product.projects) projectToProduct.set(project.slug, product.slug);
    }
    return { hasStore: true, products, projectToProduct };
  });

  const checkPlaceExists = Effect.fnUntraced(function* (
    skillName: string,
    place: MoorageSkillScope | MoorageSkillBindingTarget,
    hierarchy: ProductHierarchy,
  ) {
    if (!hierarchy.hasStore) return;
    if (place.kind === "product" && !hierarchy.products.has(place.slug)) {
      return yield* new MoorageSkillScopeViolationError({ skillName, reason: "product-missing" });
    }
    if (place.kind === "project" && !hierarchy.projectToProduct.has(place.slug)) {
      return yield* new MoorageSkillScopeViolationError({ skillName, reason: "project-missing" });
    }
  });

  const requirePerson = (skillName: string, by: MoorageWorkActor) =>
    by.type === "person"
      ? Effect.void
      : Effect.fail(
          new MoorageSkillScopeViolationError({ skillName, reason: "agent-not-allowed" }),
        );

  const listRevision = sql<{ readonly list_revision: number }>`
    SELECT list_revision FROM skill_state WHERE id = 1
  `.pipe(Effect.map(([row]) => row!.list_revision));
  yield* onListsReplaced(
    listRevision.pipe(
      Effect.flatMap((revision) => PubSub.publish(changed, { revision })),
      Effect.ignore({ log: true }),
    ),
  );

  /** Commits, then tells the apps; not interrupted in between, or they would not hear of it. */
  const committing = <A, E>(
    body: Effect.Effect<{ readonly value: A; readonly notify: boolean }, E | SqlError.SqlError>,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const { value, notify } = yield* body;
          if (!notify) return { value, change: null };
          yield* sql`UPDATE skill_state SET list_revision = list_revision + 1 WHERE id = 1`;
          return { value, change: { revision: yield* listRevision } };
        }),
      )
      .pipe(
        Effect.tap(({ change }) =>
          change === null ? Effect.void : PubSub.publish(changed, change),
        ),
        Effect.map(({ value }) => value),
        mapSqlErrors,
        Effect.uninterruptible,
      );

  const reading = <A, E>(body: Effect.Effect<A, E | SqlError.SqlError>) =>
    sql.withTransaction(body).pipe(mapSqlErrors);

  const findSkill = (name: string) =>
    sql<SkillRow>`SELECT * FROM skills WHERE name = ${name}`.pipe(Effect.map(([row]) => row));

  const requireSkill = Effect.fnUntraced(function* (skillName: string) {
    const row = yield* findSkill(skillName);
    if (!row) return yield* new MoorageSkillNotFoundError({ skillName });
    return row;
  });

  const checkRevision = Effect.fnUntraced(function* (
    skillName: string,
    expectedRevision: number,
    actualRevision: number,
  ) {
    if (expectedRevision !== actualRevision) {
      return yield* new MoorageSkillRevisionConflictError({
        skillName,
        expectedRevision,
        actualRevision,
      });
    }
  });

  const revisionDigest = (name: string, rev: number) =>
    sql<{ readonly digest: string }>`
      SELECT digest FROM skill_revisions WHERE skill_name = ${name} AND rev = ${rev}
    `.pipe(Effect.map(([row]) => row?.digest));

  const readFiles = (name: string, rev: number) =>
    sql<{
      readonly path: string;
      readonly executable: number;
      /** Null for one that is not text. */
      readonly content: Uint8Array | null;
      readonly digest: string;
      readonly bytes: number;
    }>`
      SELECT rf.path, rf.executable, b.digest, b.byte_length AS bytes,
        CASE WHEN b.is_binary = 0 THEN b.content END AS content
      FROM skill_revision_files rf
      JOIN skill_blobs b ON b.digest = rf.blob_digest
      WHERE rf.skill_name = ${name} AND rf.rev = ${rev}
      ORDER BY rf.path ASC
    `.pipe(
      Effect.map((rows) =>
        rows.map((row): MoorageSkillFile => ({
          path: row.path,
          text: row.content === null ? "" : textDecoder.decode(row.content),
          executable: row.executable === 1,
          ...(row.content === null ? { binary: { digest: row.digest, bytes: row.bytes } } : {}),
        })),
      ),
    );

  const storedBinary = (digest: string) =>
    sql<{ readonly content: Uint8Array }>`
      SELECT content FROM skill_blobs WHERE digest = ${digest} AND is_binary = 1
    `.pipe(Effect.map(([row]) => row?.content ?? null));

  const keepBlobs = (bundle: ValidatedSkillBundle, only: "binaries" | "all") =>
    Effect.forEach(
      bundle.files,
      ({ blobDigest, bytes, binary }) =>
        bytes === null || (only === "binaries" && binary === undefined)
          ? Effect.void
          : sql`
              INSERT OR IGNORE INTO skill_blobs (digest, content, byte_length, is_binary)
              VALUES (${blobDigest}, ${bytes}, ${bytes.byteLength}, ${binary === undefined ? 0 : 1})
            `,
      { discard: true },
    );

  // What only a decided suggestion had. Not with the decision: a person may have the suggestion open in
  // the editor, and their draft then only names the content.
  yield* sql`
    DELETE FROM skill_blobs
    WHERE is_binary = 1
      AND digest NOT IN (SELECT blob_digest FROM skill_revision_files)
      AND NOT EXISTS (
        SELECT 1 FROM skill_proposals
        WHERE files_json IS NOT NULL AND instr(files_json, skill_blobs.digest) > 0
      )
  `.pipe(
    Effect.catch((cause) => Effect.logWarning("Could not clear unused skill files.", { cause })),
  );

  const summaries = Effect.fnUntraced(function* (name?: string) {
    const rows = yield* sql<SummaryRow>`
      SELECT s.*, r.file_count, r.total_bytes, r.has_scripts, r.notices_json, (
        SELECT COUNT(*) FROM skill_proposals p
        WHERE p.skill_name = s.name AND p.status = 'pending'
      ) AS waiting
      FROM skills s
      JOIN skill_revisions r ON r.skill_name = s.name AND r.rev = s.head_rev
      ${name === undefined ? sql.literal("") : sql`WHERE s.name = ${name}`}
      ORDER BY s.name ASC
    `;
    const bindings = yield* sql<BindingRow>`
      SELECT * FROM skill_bindings
      ${name === undefined ? sql.literal("") : sql`WHERE skill_name = ${name}`}
      ORDER BY target_kind ASC, target_slug ASC
    `;
    const bySkill = Map.groupBy(bindings, (row) => row.skill_name);
    return rows.map((row) => summaryOf(row, (bySkill.get(row.name) ?? []).map(bindingOf)));
  });

  const summary = Effect.fnUntraced(function* (skillName: string) {
    const [found] = yield* summaries(skillName);
    return found ?? (yield* new MoorageSkillNotFoundError({ skillName }));
  });

  interface RevisionInput {
    readonly bundle: ValidatedSkillBundle;
    readonly actor: MoorageWorkActor;
    readonly note: string;
    readonly now: number;
    readonly reviewedBy: MoorageWorkActor;
  }

  const insertRevision = Effect.fnUntraced(function* (
    skillName: string,
    rev: number,
    input: RevisionInput,
  ) {
    const { bundle } = input;
    yield* sql`
      INSERT INTO skill_revisions ${sql.insert({
        skill_name: skillName,
        rev,
        digest: bundle.digest,
        description: bundle.description,
        file_count: bundle.files.length,
        total_bytes: bundle.totalBytes,
        has_scripts: bundle.hasScripts ? 1 : 0,
        notices_json: NoticesJson.write(bundle.notices),
        actor_json: ActorJson.write(input.actor),
        note: input.note,
        created_at: input.now,
        reviewed_at: input.now,
        reviewed_by_json: ActorJson.write(input.reviewedBy),
      })}
    `;
    yield* keepBlobs(bundle, "all");
    for (const file of bundle.files) {
      yield* sql`
        INSERT INTO skill_revision_files ${sql.insert({
          skill_name: skillName,
          rev,
          path: file.path,
          blob_digest: file.blobDigest,
          executable: file.executable ? 1 : 0,
        })}
      `;
    }
  });

  const insertBinding = (
    name: string,
    target: MoorageSkillBindingTarget,
    binding: {
      readonly mode: MoorageSkillActivationMode;
      readonly pinnedRev: number | null;
      readonly revision: number;
      readonly now: number;
    },
  ) =>
    sql`
      INSERT INTO skill_bindings ${sql.insert({
        skill_name: name,
        ...targetColumns(target),
        mode: binding.mode,
        pinned_rev: binding.pinnedRev,
        revision: binding.revision,
        updated_at: binding.now,
      })}
    `;

  const insertSkill = Effect.fnUntraced(function* (
    input: RevisionInput & {
      readonly name: string;
      readonly scope: MoorageSkillScope;
      readonly mode: MoorageSkillActivationMode;
      readonly source?: SkillCreateInput["source"];
      readonly replacesOwn?: boolean | undefined;
    },
  ) {
    const { name, scope, bundle, now } = input;
    if (yield* findSkill(name)) return yield* new MoorageSkillNameTakenError({ skillName: name });
    yield* sql`
      INSERT INTO skills ${sql.insert({
        name,
        ...scopeColumns(scope),
        description: bundle.description,
        head_rev: 1,
        head_digest: bundle.digest,
        revision: 1,
        retired_at: null,
        source_json: input.source ? SourceJson.write({ ...input.source, takenRev: 1 }) : null,
        replaces_own: input.replacesOwn === true ? 1 : 0,
        created_at: now,
        updated_at: now,
      })}
    `;
    yield* insertRevision(name, 1, input);
    yield* insertBinding(name, defaultTargetForScope(scope), {
      mode: input.mode,
      pinnedRev: null,
      revision: 1,
      now,
    });
  });

  const publishRevision = Effect.fnUntraced(function* (
    skill: SkillRow,
    input: RevisionInput,
    onlyFor?: string,
  ) {
    const rev = skill.head_rev + 1;
    yield* insertRevision(skill.name, rev, input);
    const others = skill.trial_rev ?? (onlyFor === undefined ? null : skill.head_rev);
    // Back to the text everybody else has, there is nothing left to try.
    const trying =
      others !== null && (yield* revisionDigest(skill.name, others)) !== input.bundle.digest;
    yield* sql`
      UPDATE skills SET
        description = ${input.bundle.description},
        head_rev = ${rev},
        head_digest = ${input.bundle.digest},
        revision = revision + 1,
        trial_project = ${trying ? (onlyFor ?? skill.trial_project) : null},
        trial_rev = ${trying ? others : null},
        updated_at = ${input.now}
      WHERE name = ${skill.name}
    `;
    return rev;
  });

  const setSource = (name: string, source: MoorageSkillSource) =>
    sql`UPDATE skills SET source_json = ${SourceJson.write(source)} WHERE name = ${name}`;

  /** Newest first and without files, which can be a megabyte each. */
  const proposalRows = (where: ReadonlyArray<Statement.Fragment>) =>
    sql<ProposalRow>`
      SELECT
        p.id, p.skill_name, p.is_new, p.base_revision, p.description, p.note, p.digest,
        p.notices_json, p.warnings_json, p.source_commit, p.changed_here, p.actor_json, p.status,
        p.created_at, p.resolved_at, p.resolved_by_json, p.resolution_note, p.published_rev,
        COALESCE(p.scope_kind, s.scope_kind) AS scope_kind,
        COALESCE(p.scope_slug, s.scope_slug) AS scope_slug
      FROM skill_proposals p
      LEFT JOIN skills s ON s.name = p.skill_name
      WHERE ${sql.and(where)}
      ORDER BY p.created_at DESC, p.rowid DESC
    `;

  const requireProposal = Effect.fnUntraced(function* (proposalId: string) {
    const [row] = yield* proposalRows([sql`p.id = ${proposalId}`]);
    return row ?? (yield* new MoorageSkillProposalNotFoundError({ proposalId }));
  });

  const requireWaiting = Effect.fnUntraced(function* (proposalId: string) {
    const row = yield* requireProposal(proposalId);
    if (row.status !== "pending") {
      return yield* new MoorageSkillScopeViolationError({
        skillName: row.skill_name,
        reason: "proposal-not-pending",
      });
    }
    return row;
  });

  const proposalFiles = (proposalId: string) =>
    sql<{ readonly files_json: string | null }>`
      SELECT files_json FROM skill_proposals WHERE id = ${proposalId}
    `.pipe(Effect.map(([row]) => (row?.files_json ? FilesJson.read(row.files_json) : [])));

  const decide = (
    where: Statement.Fragment,
    input: {
      readonly status: Exclude<MoorageSkillProposalStatus, "pending">;
      readonly by: MoorageWorkActor;
      readonly now: number;
      readonly note?: string | undefined;
      readonly publishedRev?: number;
    },
  ) =>
    sql`
      UPDATE skill_proposals SET
        status = ${input.status},
        files_json = NULL,
        resolved_at = ${input.now},
        resolved_by_json = ${ActorJson.write(input.by)},
        resolution_note = ${input.note ?? ""},
        published_rev = ${input.publishedRev ?? null}
      WHERE status = 'pending' AND ${where}
    `;

  const ofThread = ({ thread }: MoorageWorkActor) =>
    thread === undefined
      ? sql`0`
      : sql`
          source_commit IS NULL
          AND json_extract(actor_json, '$.thread.environmentId') = ${thread.environmentId}
          AND json_extract(actor_json, '$.thread.threadId') = ${thread.threadId}
        `;

  /** The waiting proposals a newer one for the same skill takes the place of. */
  const sameOrigin = (name: string, by: MoorageWorkActor, fromSource: boolean) =>
    sql`skill_name = ${name} AND (${fromSource ? sql`source_commit IS NOT NULL` : ofThread(by)})`;

  const insertProposal = Effect.fnUntraced(function* (input: {
    readonly name: string;
    readonly bundle: ValidatedSkillBundle;
    readonly by: MoorageWorkActor;
    readonly note: string | undefined;
    readonly now: number;
    readonly base:
      | { readonly rev: number; readonly files: ReadonlyArray<MoorageSkillFile> }
      | { readonly scope: MoorageSkillScope };
    readonly fromSource: { readonly commit: string; readonly changedHere: boolean } | null;
  }) {
    const { name, bundle, by, now, base, fromSource } = input;
    yield* decide(sameOrigin(name, by, fromSource !== null), { status: "withdrawn", by, now });
    yield* keepBlobs(bundle, "binaries");
    const [waiting] = yield* sql<{ readonly skill: number; readonly thread: number }>`
      SELECT
        COUNT(CASE WHEN skill_name = ${name} THEN 1 END) AS skill,
        COUNT(CASE WHEN ${ofThread(by)} THEN 1 END) AS thread
      FROM skill_proposals WHERE status = 'pending'
    `;
    if (waiting!.skill >= MAX_WAITING || waiting!.thread >= MAX_WAITING) {
      return yield* new MoorageSkillScopeViolationError({
        skillName: name,
        reason: "too-many-proposals",
      });
    }
    const id = `sp_${Buffer.from(yield* random.randomBytes(8)).toString("hex")}`;
    const isNew = "scope" in base;
    yield* sql`
      INSERT INTO skill_proposals ${sql.insert({
        id,
        skill_name: name,
        is_new: isNew ? 1 : 0,
        base_revision: isNew ? null : base.rev,
        ...(isNew ? scopeColumns(base.scope) : { scope_kind: null, scope_slug: null }),
        description: bundle.description,
        note: input.note ?? "",
        digest: bundle.digest,
        files_json: FilesJson.write(bundle.files),
        notices_json: NoticesJson.write(bundle.notices),
        warnings_json: WarningsJson.write(
          proposalWarnings(name, isNew ? [] : base.files, bundle.files),
        ),
        source_commit: fromSource?.commit ?? null,
        changed_here: fromSource?.changedHere ? 1 : 0,
        actor_json: ActorJson.write(by),
        status: "pending",
        created_at: now,
      })}
    `;
    return proposalOf(yield* requireProposal(id));
  });

  const list = Effect.fn("SkillStore.list")((input?: MoorageSkillsListInput) =>
    reading(
      Effect.gen(function* () {
        const query = input?.query?.trim().toLowerCase() ?? "";
        const scope = input?.scope;
        const skills = (yield* summaries()).filter(
          (skill) =>
            (input?.includeRetired || skill.retiredAt === null) &&
            (scope === undefined ||
              (skill.scope.kind === scope.kind &&
                scopeColumns(skill.scope).scope_slug === scopeColumns(scope).scope_slug)) &&
            (skill.name.includes(query) || skill.description.toLowerCase().includes(query)),
        );
        const [waiting] = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM skill_proposals WHERE status = 'pending'
        `;
        return {
          revision: yield* listRevision,
          skills,
          pendingProposals: waiting!.count,
        } satisfies MoorageSkillsList;
      }),
    ),
  );

  const changes: SkillStore["Service"]["changes"] = Stream.unwrap(
    Effect.gen(function* () {
      // Subscribed before the read, so a change in between is not missed.
      const subscription = yield* PubSub.subscribe(changed);
      const revision = yield* listRevision;
      return Stream.concat(Stream.make({ revision }), Stream.fromSubscription(subscription));
    }).pipe(mapSqlErrors),
  );

  const get = Effect.fn("SkillStore.get")((name: string) =>
    reading(
      Effect.gen(function* () {
        const skill = yield* summary(name);
        const revisions = yield* sql<RevisionRow>`
          SELECT r.*, p.resolution_note AS review_note
          FROM skill_revisions r
          LEFT JOIN skill_proposals p ON p.skill_name = r.skill_name AND p.published_rev = r.rev
          WHERE r.skill_name = ${name}
          ORDER BY r.rev DESC
        `;
        const waiting = yield* proposalRows([
          sql`p.skill_name = ${name}`,
          sql`p.status = 'pending'`,
        ]);
        return {
          skill,
          revisions: revisions.map(revisionSummaryOf),
          headFiles: yield* readFiles(name, skill.headRev),
          proposals: waiting.map(proposalOf),
        } satisfies MoorageSkillDetail;
      }),
    ),
  );

  const getRevision = Effect.fn("SkillStore.getRevision")(
    ({ name, rev }: { readonly name: string; readonly rev: number }) =>
      reading(
        Effect.gen(function* () {
          const [row] = yield* sql<RevisionRow>`
            SELECT * FROM skill_revisions WHERE skill_name = ${name} AND rev = ${rev}
          `;
          if (!row) {
            yield* requireSkill(name);
            return yield* new MoorageSkillScopeViolationError({
              skillName: name,
              reason: "revision-missing",
            });
          }
          return {
            name,
            rev: row.rev,
            digest: row.digest,
            description: row.description,
            files: yield* readFiles(name, rev),
            notices: NoticesJson.read(row.notices_json),
            actor: ActorJson.read(row.actor_json),
            note: row.note,
            createdAt: row.created_at,
          } satisfies MoorageSkillRevisionDetail;
        }),
      ),
  );

  const fileContent = Effect.fn("SkillStore.fileContent")(function* (digest: string) {
    const content = yield* storedBinary(digest).pipe(mapSqlErrors);
    return (
      content ??
      (yield* new MoorageSkillInvalidBundleError({ path: ".", reason: "file-not-found" }))
    );
  });

  /** What an app sent as a whole skill, with the content it only named. */
  const receivedFile = Effect.fnUntraced(function* (
    file: MoorageSkillFileInput | SkillFileWithContent,
  ) {
    if ("data" in file) return skillFileOf(file);
    if (file.binary === undefined || "content" in file) return file;
    const data = yield* storedBinary(file.binary.digest).pipe(mapSqlErrors);
    if (data === null)
      return yield* new MoorageSkillInvalidBundleError({
        path: file.path,
        reason: "file-not-found",
      });
    return skillFileOf({ path: file.path, data, executable: file.executable });
  });

  const createMany = Effect.fn("SkillStore.createMany")(function* (
    inputs: ReadonlyArray<SkillCreateInput>,
    by: MoorageWorkActor,
  ) {
    const hierarchy = yield* loadHierarchy();
    const now = yield* Clock.currentTimeMillis;
    const checked = yield* Effect.forEach(inputs, (input) =>
      Effect.gen(function* () {
        yield* requirePerson(input.name, by);
        yield* checkPlaceExists(input.name, input.scope, hierarchy);
        const files = yield* Effect.forEach(input.files, receivedFile);
        return { input, bundle: yield* validateSkillBundle({ skillName: input.name, files }) };
      }),
    );
    return yield* committing(
      Effect.gen(function* () {
        for (const { input, bundle } of checked) {
          yield* insertSkill({
            name: input.name,
            scope: input.scope,
            mode: input.initialMode ?? "listed",
            source: input.source,
            replacesOwn: input.replacesOwn,
            bundle,
            actor: by,
            note: input.note ?? "",
            now,
            reviewedBy: by,
          });
        }
        return {
          value: yield* Effect.forEach(checked, ({ input }) => summary(input.name)),
          notify: true,
        };
      }),
    );
  });

  const create = Effect.fn("SkillStore.create")(
    (input: MoorageSkillCreateInput, by: MoorageWorkActor) =>
      Effect.map(createMany([input], by), ([created]) => created!),
  );

  const isBinding = (name: string, target: MoorageSkillBindingTarget) => {
    const { target_kind, target_slug } = targetColumns(target);
    return sql`
      skill_name = ${name} AND target_kind = ${target_kind} AND target_slug = ${target_slug}
    `;
  };

  const findBinding = (name: string, target: MoorageSkillBindingTarget) =>
    sql<BindingRow>`SELECT * FROM skill_bindings WHERE ${isBinding(name, target)}`.pipe(
      Effect.map(([row]) => row),
    );

  /** What a place gets once it has no setting of its own. */
  const settingAbove = Effect.fnUntraced(function* (
    name: string,
    target: MoorageSkillBindingTarget,
    hierarchy: ProductHierarchy,
  ) {
    if (target.kind === "everywhere") return undefined;
    const product =
      target.kind === "project" ? hierarchy.projectToProduct.get(target.slug) : undefined;
    const own =
      product === undefined
        ? undefined
        : yield* findBinding(name, { kind: "product", slug: product });
    return own ?? (yield* findBinding(name, { kind: "everywhere" }));
  });

  /** Ends a place's fixed version, and its whole setting where that says no more than the one above. */
  const followNewest = Effect.fnUntraced(function* (
    row: BindingRow,
    input: {
      readonly revision: number;
      readonly now: number;
      readonly hierarchy: ProductHierarchy;
    },
  ) {
    const target = targetFromRow(row.target_kind, row.target_slug);
    const above = yield* settingAbove(row.skill_name, target, input.hierarchy);
    yield* sql`DELETE FROM skill_bindings WHERE ${isBinding(row.skill_name, target)}`;
    if (above?.mode === row.mode && above.pinned_rev === null) return;
    yield* insertBinding(row.skill_name, target, {
      mode: row.mode,
      pinnedRev: null,
      revision: input.revision,
      now: input.now,
    });
  });

  /** An app from before skills held pictures sees one as empty text, and would bring it back as that. */
  const refuseEmptiedBinaries = Effect.fnUntraced(function* (input: MoorageSkillPublishInput) {
    const emptied = input.changes.flatMap((change) =>
      "text" in change && change.text === "" ? [change.path] : [],
    );
    if (emptied.length === 0) return;
    const [lost] = yield* sql<{ readonly path: string }>`
      SELECT rf.path FROM skill_revision_files rf
      JOIN skill_blobs b ON b.digest = rf.blob_digest
      WHERE rf.skill_name = ${input.name} AND b.is_binary = 1 AND rf.path IN ${sql.in(emptied)}
      LIMIT 1
    `;
    if (lost !== undefined)
      return yield* new MoorageSkillInvalidBundleError({
        path: lost.path,
        reason: "binary-content",
      });
  });

  const publish = Effect.fn("SkillStore.publish")(function* (
    input: MoorageSkillPublishInput,
    by: MoorageWorkActor,
  ) {
    const { onlyFor } = input;
    yield* requirePerson(input.name, by);
    const hierarchy = yield* loadHierarchy();
    const trialPlace = onlyFor === undefined ? null : ({ kind: "project", slug: onlyFor } as const);
    if (trialPlace !== null) yield* checkPlaceExists(input.name, trialPlace, hierarchy);
    const now = yield* Clock.currentTimeMillis;
    return yield* committing(
      Effect.gen(function* () {
        const skill = yield* requireSkill(input.name);
        if (skill.retired_at !== null) {
          return yield* new MoorageSkillRetiredError({ skillName: input.name });
        }
        if (
          trialPlace !== null &&
          !targetFitsScope(trialPlace, scopeFromRow(skill.scope_kind, skill.scope_slug), hierarchy)
        ) {
          return yield* new MoorageSkillScopeViolationError({
            skillName: input.name,
            reason: "target-above-scope",
          });
        }
        if (input.expectedHeadRev > skill.head_rev) {
          return yield* new MoorageSkillRevisionConflictError({
            skillName: input.name,
            expectedRevision: input.expectedHeadRev,
            actualRevision: skill.head_rev,
          });
        }
        yield* refuseEmptiedBinaries(input);
        const base = yield* readFiles(input.name, input.expectedHeadRev);
        const bundle = yield* validateSkillBundle({
          skillName: input.name,
          files: yield* applyBundleChanges(base, input.changes, storedBinary),
        });
        // Before the conflict: sending the same again after a lost answer is no conflict.
        const isNewVersion = bundle.digest !== skill.head_digest;
        if (isNewVersion) {
          yield* checkRevision(input.name, input.expectedHeadRev, skill.head_rev);
          const revision = {
            bundle,
            actor: by,
            note: input.note ?? "",
            now,
            reviewedBy: by,
          };
          yield* publishRevision(skill, revision, onlyFor);
          if (input.movePinned) {
            // From above, so a place is compared with what the one above it has now.
            // While a trial goes on, following the newest gives the others an even older version.
            const { trial_project } = yield* requireSkill(skill.name);
            const pinned = yield* sql<BindingRow>`
              SELECT * FROM skill_bindings
              WHERE skill_name = ${skill.name} AND pinned_rev = ${skill.head_rev}
                AND (${trial_project} IS NULL
                  OR (target_kind = 'project' AND target_slug = ${trial_project}))
              ORDER BY CASE target_kind WHEN 'everywhere' THEN 0 WHEN 'product' THEN 1 ELSE 2 END
            `;
            for (const row of pinned) {
              yield* followNewest(row, { revision: skill.revision + 1, now, hierarchy });
            }
          }
        }
        const value: MoorageSkillPublishResult = {
          skill: yield* summary(input.name),
          files: bundle.files.map(({ bytes: _, blobDigest: __, ...file }) => file),
          changed: isNewVersion,
        };
        return { value, notify: isNewVersion };
      }),
    );
  });

  const touch = (name: string, now: number) =>
    sql`UPDATE skills SET revision = revision + 1, updated_at = ${now} WHERE name = ${name}`;

  const setBinding = Effect.fn("SkillStore.setBinding")(function* (
    input: MoorageSkillSetBindingInput,
    by: MoorageWorkActor,
  ) {
    const { name, target } = input;
    yield* requirePerson(name, by);
    const hierarchy = yield* loadHierarchy();
    yield* checkPlaceExists(name, target, hierarchy);
    const now = yield* Clock.currentTimeMillis;
    return yield* committing(
      Effect.gen(function* () {
        const skill = yield* requireSkill(name);
        if (skill.retired_at !== null) {
          return yield* new MoorageSkillRetiredError({ skillName: name });
        }
        if (!targetFitsScope(target, scopeFromRow(skill.scope_kind, skill.scope_slug), hierarchy)) {
          return yield* new MoorageSkillScopeViolationError({
            skillName: name,
            reason: "target-above-scope",
          });
        }
        if (
          input.pinnedRev !== null &&
          (yield* revisionDigest(name, input.pinnedRev)) === undefined
        ) {
          return yield* new MoorageSkillScopeViolationError({
            skillName: name,
            reason: "revision-missing",
          });
        }
        const current = yield* findBinding(name, target);
        if ((current?.revision ?? null) !== input.expectedRevision) {
          // The error has no "none"; the skill's own revision stands for it.
          return yield* new MoorageSkillRevisionConflictError({
            skillName: name,
            expectedRevision: input.expectedRevision ?? skill.revision,
            actualRevision: current?.revision ?? skill.revision,
          });
        }
        const revision = skill.revision + 1;
        if (
          current !== undefined &&
          current.pinned_rev !== null &&
          input.pinnedRev === null &&
          input.mode === current.mode
        ) {
          yield* followNewest(current, { revision, now, hierarchy });
        } else {
          yield* sql`DELETE FROM skill_bindings WHERE ${isBinding(name, target)}`;
          yield* insertBinding(name, target, {
            mode: input.mode,
            pinnedRev: input.pinnedRev,
            revision,
            now,
          });
        }
        yield* touch(name, now);
        return { value: yield* summary(name), notify: true };
      }),
    );
  });

  const resetBinding = Effect.fn("SkillStore.resetBinding")(function* (
    input: MoorageSkillResetBindingInput,
    by: MoorageWorkActor,
  ) {
    const { name, target } = input;
    yield* requirePerson(name, by);
    const now = yield* Clock.currentTimeMillis;
    return yield* committing(
      Effect.gen(function* () {
        yield* requireSkill(name);
        const current = yield* findBinding(name, target);
        if (current !== undefined) {
          yield* checkRevision(name, input.expectedRevision, current.revision);
          yield* sql`DELETE FROM skill_bindings WHERE ${isBinding(name, target)}`;
          yield* touch(name, now);
        }
        return { value: yield* summary(name), notify: current !== undefined };
      }),
    );
  });

  const setScope = Effect.fn("SkillStore.setScope")(function* (
    input: MoorageSkillSetScopeInput,
    by: MoorageWorkActor,
  ) {
    const { name, scope } = input;
    yield* requirePerson(name, by);
    const hierarchy = yield* loadHierarchy();
    yield* checkPlaceExists(name, scope, hierarchy);
    const now = yield* Clock.currentTimeMillis;
    return yield* committing(
      Effect.gen(function* () {
        const skill = yield* requireSkill(name);
        yield* checkRevision(name, input.expectedRevision, skill.revision);
        if (skill.retired_at !== null) {
          return yield* new MoorageSkillRetiredError({ skillName: name });
        }
        const bindings = (yield* sql<BindingRow>`
          SELECT * FROM skill_bindings WHERE skill_name = ${name}
        `).map(bindingOf);
        const blocking = bindings.filter(
          ({ target }) => !targetFitsScope(target, scope, hierarchy),
        );
        if (blocking.length > 0) {
          if (!input.resetBlocking) {
            return yield* new MoorageSkillScopeViolationError({
              skillName: name,
              reason: "bindings-above-new-scope",
              blockingTargets: blocking.map(({ target }) => target),
            });
          }
          for (const { target } of blocking) {
            yield* sql`DELETE FROM skill_bindings WHERE ${isBinding(name, target)}`;
          }
          const whole = defaultTargetForScope(scope);
          const product =
            scope.kind === "project" ? hierarchy.projectToProduct.get(scope.slug) : undefined;
          // What applied there until now, else whatever it had elsewhere.
          const had =
            blocking.find(({ target }) => target.kind === "product" && target.slug === product) ??
            blocking.find(({ target }) => target.kind === "everywhere") ??
            blocking[0]!;
          if ((yield* findBinding(name, whole)) === undefined) {
            yield* insertBinding(name, whole, {
              mode: had.mode,
              pinnedRev: had.pinnedRev,
              revision: skill.revision + 1,
              now,
            });
          }
        }
        yield* sql`UPDATE skills SET ${sql.update(scopeColumns(scope))} WHERE name = ${name}`;
        yield* touch(name, now);
        return { value: yield* summary(name), notify: true };
      }),
    );
  });

  // Traced by retire and unretire.
  const setRetired = Effect.fnUntraced(function* (
    { name, expectedRevision }: MoorageSkillLifecycleInput,
    by: MoorageWorkActor,
    retired: boolean,
  ) {
    yield* requirePerson(name, by);
    const now = yield* Clock.currentTimeMillis;
    return yield* committing(
      Effect.gen(function* () {
        const skill = yield* requireSkill(name);
        yield* checkRevision(name, expectedRevision, skill.revision);
        const changes = (skill.retired_at !== null) !== retired;
        if (changes) {
          yield* sql`UPDATE skills SET retired_at = ${retired ? now : null} WHERE name = ${name}`;
          yield* touch(name, now);
        }
        return { value: yield* summary(name), notify: changes };
      }),
    );
  });

  const retire = Effect.fn("SkillStore.retire")(
    (input: MoorageSkillLifecycleInput, by: MoorageWorkActor) => setRetired(input, by, true),
  );
  const unretire = Effect.fn("SkillStore.unretire")(
    (input: MoorageSkillLifecycleInput, by: MoorageWorkActor) => setRetired(input, by, false),
  );

  const endTrial = Effect.fn("SkillStore.endTrial")(function* (
    { name, expectedRevision }: MoorageSkillLifecycleInput,
    by: MoorageWorkActor,
  ) {
    yield* requirePerson(name, by);
    const now = yield* Clock.currentTimeMillis;
    return yield* committing(
      Effect.gen(function* () {
        const skill = yield* requireSkill(name);
        const changes = skill.trial_rev !== null;
        if (changes) {
          yield* checkRevision(name, expectedRevision, skill.revision);
          yield* sql`
            UPDATE skills SET trial_project = NULL, trial_rev = NULL WHERE name = ${name}
          `;
          yield* touch(name, now);
        }
        return { value: yield* summary(name), notify: changes };
      }),
    );
  });

  const setReplacesOwn = Effect.fn("SkillStore.setReplacesOwn")(function* (
    { name, replacesOwn, expectedRevision }: MoorageSkillSetReplacesOwnInput,
    by: MoorageWorkActor,
  ) {
    yield* requirePerson(name, by);
    const now = yield* Clock.currentTimeMillis;
    return yield* committing(
      Effect.gen(function* () {
        const skill = yield* requireSkill(name);
        const changes = (skill.replaces_own === 1) !== replacesOwn;
        if (changes) {
          yield* checkRevision(name, expectedRevision, skill.revision);
          yield* sql`
            UPDATE skills SET replaces_own = ${replacesOwn ? 1 : 0} WHERE name = ${name}
          `;
          yield* touch(name, now);
        }
        return { value: yield* summary(name), notify: changes };
      }),
    );
  });

  /** The skill a proposal is for, still at the version it was made from. */
  const requireBase = Effect.fnUntraced(function* (name: string, baseRevision: number) {
    const skill = yield* requireSkill(name);
    if (skill.retired_at !== null) {
      return yield* new MoorageSkillRetiredError({ skillName: name });
    }
    yield* checkRevision(name, baseRevision, skill.head_rev);
    return skill;
  });

  const propose = Effect.fn("SkillStore.propose")(function* (
    input: SkillProposeInput,
    by: MoorageWorkActor,
  ) {
    const { name, note } = input;
    const hierarchy = yield* loadHierarchy();
    const now = yield* Clock.currentTimeMillis;
    return yield* committing(
      Effect.gen(function* () {
        const isNew = input.baseRevision === undefined;
        if (isNew) {
          if (yield* findSkill(name)) {
            return yield* new MoorageSkillNameTakenError({ skillName: name });
          }
          yield* checkPlaceExists(name, input.scope, hierarchy);
        }
        const skill = isNew ? null : yield* requireBase(name, input.baseRevision);
        const files = skill === null ? [] : yield* readFiles(name, skill.head_rev);
        const bundle = yield* validateSkillBundle({
          skillName: name,
          files: yield* applyBundleChanges(files, input.changes, storedBinary),
        });
        if (skill !== null && bundle.digest === skill.head_digest) {
          return yield* new MoorageSkillScopeViolationError({
            skillName: name,
            reason: "nothing-changed",
          });
        }
        const base = isNew ? { scope: input.scope } : { rev: input.baseRevision, files };
        const value = yield* insertProposal({
          name,
          bundle,
          by,
          note,
          now,
          base,
          fromSource: null,
        });
        return { value, notify: true };
      }),
    );
  });

  const proposeFromSource = Effect.fn("SkillStore.proposeFromSource")(function* (
    input: SkillProposeFromSourceInput,
    by: MoorageWorkActor,
  ) {
    const { name, commit } = input;
    yield* requirePerson(name, by);
    const bundle = yield* validateSkillBundle({ skillName: name, files: input.files });
    const now = yield* Clock.currentTimeMillis;
    return yield* committing(
      Effect.gen(function* () {
        const skill = yield* requireBase(name, input.expectedHeadRev);
        if (skill.source_json === null) {
          return yield* new MoorageSkillNotFoundError({ skillName: name });
        }
        const source = SourceJson.read(skill.source_json);
        const inUse = bundle.digest === skill.head_digest;
        if (inUse || bundle.digest === (yield* revisionDigest(name, source.takenRev))) {
          yield* setSource(name, {
            ...source,
            commit,
            takenRev: inUse ? skill.head_rev : source.takenRev,
          });
          yield* decide(sameOrigin(name, by, true), { status: "withdrawn", by, now });
          return { value: null, notify: true };
        }
        const value = yield* insertProposal({
          name,
          bundle,
          by,
          note: input.note,
          now,
          base: { rev: skill.head_rev, files: yield* readFiles(name, skill.head_rev) },
          fromSource: { commit, changedHere: input.changedHere },
        });
        return { value, notify: true };
      }),
    );
  });

  const listProposals = Effect.fn("SkillStore.listProposals")(
    (input?: MoorageSkillProposalsListInput) =>
      proposalRows([
        ...(input?.name === undefined ? [] : [sql`p.skill_name = ${input.name}`]),
        ...(input?.status === undefined ? [] : [sql`p.status = ${input.status}`]),
      ]).pipe(
        Effect.map((rows): MoorageSkillProposalsList => ({ proposals: rows.map(proposalOf) })),
        mapSqlErrors,
      ),
  );

  const getProposal = Effect.fn("SkillStore.getProposal")((proposalId: string) =>
    reading(
      Effect.gen(function* () {
        const row = yield* requireProposal(proposalId);
        const waits = row.status === "pending";
        return {
          proposal: proposalOf(row),
          files: yield* proposalFiles(proposalId),
          baseFiles:
            waits && row.base_revision !== null
              ? yield* readFiles(row.skill_name, row.base_revision)
              : [],
        } satisfies MoorageSkillProposalDetail;
      }),
    ),
  );

  const approveProposal = Effect.fn("SkillStore.approveProposal")(function* (
    input: MoorageSkillProposalDecisionInput,
    by: MoorageWorkActor,
  ) {
    const hierarchy = yield* loadHierarchy();
    const now = yield* Clock.currentTimeMillis;
    return yield* committing(
      Effect.gen(function* () {
        const row = yield* requireWaiting(input.proposalId);
        const name = row.skill_name;
        yield* requirePerson(name, by);
        const bundle = yield* validateSkillBundle({
          skillName: name,
          files: yield* proposalFiles(row.id),
        });
        const revision: RevisionInput = {
          bundle,
          actor: ActorJson.read(row.actor_json),
          note: row.note,
          now,
          reviewedBy: by,
        };
        let publishedRev = 1;
        if (row.base_revision === null) {
          const scope = scopeFromRow(row.scope_kind, row.scope_slug);
          yield* checkPlaceExists(name, scope, hierarchy);
          yield* insertSkill({ ...revision, name, scope, mode: "listed" });
        } else {
          const skill = yield* requireBase(name, row.base_revision);
          publishedRev = yield* publishRevision(skill, revision);
          if (row.source_commit !== null && skill.source_json !== null) {
            yield* setSource(name, {
              ...SourceJson.read(skill.source_json),
              commit: row.source_commit,
              takenRev: publishedRev,
            });
          }
        }
        yield* decide(sql`id = ${row.id}`, {
          status: "approved",
          by,
          now,
          note: input.note,
          publishedRev,
        });
        const value: MoorageSkillProposalApproveResult = {
          proposal: proposalOf(yield* requireProposal(row.id)),
          skill: yield* summary(name),
        };
        return { value, notify: true };
      }),
    );
  });

  const rejectProposal = Effect.fn("SkillStore.rejectProposal")(function* (
    input: MoorageSkillProposalDecisionInput,
    by: MoorageWorkActor,
  ) {
    const now = yield* Clock.currentTimeMillis;
    return yield* committing(
      Effect.gen(function* () {
        const row = yield* requireWaiting(input.proposalId);
        yield* requirePerson(row.skill_name, by);
        yield* decide(sql`id = ${row.id}`, { status: "rejected", by, now, note: input.note });
        return { value: proposalOf(yield* requireProposal(row.id)), notify: true };
      }),
    );
  });

  const withdrawProposal = Effect.fn("SkillStore.withdrawProposal")(function* (
    proposalId: string,
    by: MoorageWorkActor,
  ) {
    const now = yield* Clock.currentTimeMillis;
    return yield* committing(
      Effect.gen(function* () {
        const row = yield* requireWaiting(proposalId);
        const { thread } = ActorJson.read(row.actor_json);
        if (
          thread === undefined ||
          thread.environmentId !== by.thread?.environmentId ||
          thread.threadId !== by.thread.threadId
        ) {
          return yield* new MoorageSkillScopeViolationError({
            skillName: row.skill_name,
            reason: "agent-not-allowed",
          });
        }
        yield* decide(sql`id = ${row.id}`, { status: "withdrawn", by, now });
        return { value: proposalOf(yield* requireProposal(row.id)), notify: true };
      }),
    );
  });

  const resolveForProject = Effect.fn("SkillStore.resolveForProject")(function* (project: string) {
    const hierarchy = yield* loadHierarchy();
    const product = hierarchy.projectToProduct.get(project) ?? null;
    // A skill's own row for the nearest place comes first.
    const rows = yield* sql<ResolvedRow>`
      SELECT s.name, s.scope_kind, s.scope_slug, s.head_rev, s.retired_at, s.replaces_own,
        b.target_kind, b.target_slug, b.mode, b.pinned_rev,
        r.rev, r.digest, r.description, r.has_scripts
      FROM skills s
      JOIN skill_bindings b ON b.skill_name = s.name AND (
        b.target_kind = 'everywhere'
        OR (b.target_kind = 'product' AND b.target_slug = ${product})
        OR (b.target_kind = 'project' AND b.target_slug = ${project})
      )
      JOIN skill_revisions r
        ON r.skill_name = s.name AND r.rev = COALESCE(
          b.pinned_rev,
          CASE WHEN s.trial_project <> ${project} THEN s.trial_rev END,
          s.head_rev
        )
      WHERE s.scope_kind = 'shared'
        OR (s.scope_kind = 'product' AND s.scope_slug = ${product})
        OR (s.scope_kind = 'project' AND s.scope_slug = ${project})
      ORDER BY s.name ASC,
        CASE b.target_kind WHEN 'project' THEN 0 WHEN 'product' THEN 1 ELSE 2 END ASC
    `.pipe(mapSqlErrors);

    const skills: Array<MoorageResolvedSkill> = [];
    const brokenPins: Array<MoorageBrokenSkillPin> = [];
    let previous: string | null = null;
    for (const row of rows) {
      if (row.name === previous) continue;
      previous = row.name;
      const target = targetFromRow(row.target_kind, row.target_slug);
      if (row.retired_at !== null) {
        if (row.pinned_rev !== null) {
          brokenPins.push({ name: row.name, target, pinnedRev: row.pinned_rev });
        }
        continue;
      }
      if (row.mode === "off") continue;
      skills.push({
        name: row.name,
        description: row.description,
        scope: scopeFromRow(row.scope_kind, row.scope_slug),
        mode: row.mode,
        effectiveRev: row.rev,
        headRev: row.head_rev,
        stalePin: row.rev !== row.head_rev,
        digest: row.digest,
        hasScripts: row.has_scripts === 1,
        sourceTarget: target,
        ...(row.replaces_own === 1 ? { replacesOwn: true } : {}),
      });
    }
    return {
      project,
      product,
      setDigest: computeResolvedSetDigest(skills),
      skills,
      brokenPins,
    } satisfies MoorageResolvedSkillSet;
  });

  return SkillStore.of({
    list,
    size: mapSqlErrors(
      Effect.map(
        sql<{ readonly skills: number }>`SELECT COUNT(*) AS skills FROM skills`,
        ([row]) => row!.skills,
      ),
    ),
    changes,
    get,
    getRevision,
    fileContent,
    create,
    createMany,
    publish,
    endTrial,
    setReplacesOwn,
    setBinding,
    resetBinding,
    setScope,
    retire,
    unretire,
    propose,
    proposeFromSource,
    listProposals,
    getProposal,
    approveProposal,
    rejectProposal,
    withdrawProposal,
    resolveForProject,
  });
});

export const layer = Layer.effect(SkillStore, make);
