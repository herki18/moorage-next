import {
  type MoorageBrokenSkillPin,
  type MoorageResolvedSkill,
  type MoorageResolvedSkillSet,
  type MoorageSkillActivationMode,
  type MoorageSkillBinding,
  type MoorageSkillBindingTarget,
  type MoorageSkillCreateInput,
  type MoorageSkillDetail,
  type MoorageSkillFile,
  type MoorageSkillFileChange,
  MoorageSkillInvalidBundleError,
  type MoorageSkillLifecycleInput,
  MoorageSkillNameTakenError,
  MoorageSkillNotFoundError,
  MoorageSkillNotice,
  type MoorageSkillProposal,
  type MoorageSkillProposalApproveResult,
  type MoorageSkillProposalDecisionInput,
  MoorageSkillProposalNotFoundError,
  type MoorageSkillProposalsList,
  type MoorageSkillProposalsListInput,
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
  type MoorageSkillSetScopeInput,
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
import * as Stream from "effect/Stream";

import * as ProductStore from "../products/ProductStore.ts";
import {
  applyBundleChanges,
  computeResolvedSetDigest,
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

export interface SkillProposeInput {
  readonly name: string;
  readonly baseRevision?: number | undefined;
  readonly scope?: MoorageSkillScope | undefined;
  readonly changes: ReadonlyArray<MoorageSkillFileChange>;
  readonly description?: string | undefined;
  readonly note?: string | undefined;
}

export type SkillProposeResult =
  | { readonly status: "pending"; readonly proposal: MoorageSkillProposal }
  | { readonly status: "published"; readonly detail: MoorageSkillDetail };

/**
 * Versioned multi-file skill bundles and Shared/Product/Project bindings.
 * All AI safety rules (proposal-gating, human-only bindings/scope/retire, server-stamped actors)
 * are enforced here so no transport or MCP handler can bypass them.
 */
export class SkillStore extends Context.Service<
  SkillStore,
  {
    readonly list: (
      input?: MoorageSkillsListInput,
    ) => Effect.Effect<MoorageSkillsList, MoorageSkillUnavailableError>;
    readonly changes: Stream.Stream<MoorageSkillsChange, MoorageSkillUnavailableError>;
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
    readonly readRevisionFiles: (
      name: string,
      rev: number,
    ) => Effect.Effect<
      ReadonlyArray<MoorageSkillFile>,
      MoorageSkillNotFoundError | MoorageSkillScopeViolationError | MoorageSkillUnavailableError
    >;
    readonly create: (
      input: MoorageSkillCreateInput,
      by: MoorageWorkActor,
    ) => Effect.Effect<MoorageSkillDetail, SkillChangeError>;
    readonly publish: (
      input: MoorageSkillPublishInput,
      by: MoorageWorkActor,
    ) => Effect.Effect<MoorageSkillPublishResult, SkillChangeError>;
    readonly setBinding: (
      input: MoorageSkillSetBindingInput,
      by: MoorageWorkActor,
    ) => Effect.Effect<MoorageSkillDetail, SkillChangeError>;
    readonly resetBinding: (
      input: MoorageSkillResetBindingInput,
      by: MoorageWorkActor,
    ) => Effect.Effect<MoorageSkillDetail, SkillChangeError>;
    readonly setScope: (
      input: MoorageSkillSetScopeInput,
      by: MoorageWorkActor,
    ) => Effect.Effect<MoorageSkillDetail, SkillChangeError>;
    readonly retire: (
      input: MoorageSkillLifecycleInput,
      by: MoorageWorkActor,
    ) => Effect.Effect<MoorageSkillDetail, SkillChangeError>;
    readonly unretire: (
      input: MoorageSkillLifecycleInput,
      by: MoorageWorkActor,
    ) => Effect.Effect<MoorageSkillDetail, SkillChangeError>;
    readonly propose: (
      input: SkillProposeInput,
      by: MoorageWorkActor,
    ) => Effect.Effect<SkillProposeResult, SkillChangeError>;
    readonly listProposals: (
      input?: MoorageSkillProposalsListInput,
    ) => Effect.Effect<MoorageSkillProposalsList, MoorageSkillUnavailableError>;
    readonly approveProposal: (
      input: MoorageSkillProposalDecisionInput,
      by: MoorageWorkActor,
    ) => Effect.Effect<MoorageSkillProposalApproveResult, SkillChangeError>;
    readonly rejectProposal: (
      input: MoorageSkillProposalDecisionInput,
      by: MoorageWorkActor,
    ) => Effect.Effect<MoorageSkillProposal, SkillChangeError>;
    readonly withdrawProposal: (
      input: MoorageSkillProposalDecisionInput,
      by: MoorageWorkActor,
    ) => Effect.Effect<MoorageSkillProposal, SkillChangeError>;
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
const FilesJson = codec(
  Schema.Array(
    Schema.Struct({
      path: Schema.String,
      text: Schema.String,
      executable: Schema.Boolean,
    }),
  ),
);
const textDecoder = new TextDecoder();

interface SkillRow {
  readonly name: string;
  readonly scope_kind: "shared" | "product" | "project";
  readonly scope_slug: string;
  readonly description: string;
  readonly head_rev: number;
  readonly head_digest: string;
  readonly revision: number;
  readonly retired_at: number | null;
  readonly created_at: number;
  readonly updated_at: number;
}

interface RevisionRow {
  readonly skill_name: string;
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
}

interface RevisionFileRow {
  readonly path: string;
  readonly executable: number;
  readonly content: Uint8Array | string;
}

interface BindingRow {
  readonly skill_name: string;
  readonly target_kind: "everywhere" | "product" | "project";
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
  readonly scope_kind: "shared" | "product" | "project";
  readonly scope_slug: string;
  readonly description: string;
  readonly note: string;
  readonly digest: string;
  readonly files_json: string;
  readonly notices_json: string;
  readonly has_scripts: number;
  readonly touches_allowed_tools: number;
  readonly actor_json: string;
  readonly status: "pending" | "approved" | "rejected" | "withdrawn";
  readonly created_at: number;
  readonly resolved_at: number | null;
  readonly resolved_by_json: string | null;
  readonly resolution_note: string;
  readonly published_rev: number | null;
}

interface ProductHierarchy {
  readonly hasStore: boolean;
  readonly products: ReadonlySet<string>;
  readonly projectToProduct: ReadonlyMap<string, string>;
}

const scopeFromRow = (kind: "shared" | "product" | "project", slug: string): MoorageSkillScope =>
  kind === "shared" ? { kind: "shared" } : { kind, slug };

const scopeColumns = (scope: MoorageSkillScope) => ({
  scope_kind: scope.kind,
  scope_slug: scope.kind === "shared" ? "" : scope.slug,
});

const targetFromRow = (
  kind: "everywhere" | "product" | "project",
  slug: string,
): MoorageSkillBindingTarget => (kind === "everywhere" ? { kind: "everywhere" } : { kind, slug });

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
  files: FilesJson.read(row.files_json),
  notices: NoticesJson.read(row.notices_json),
  hasScripts: row.has_scripts === 1,
  touchesAllowedTools: row.touches_allowed_tools === 1,
  actor: ActorJson.read(row.actor_json),
  status: row.status,
  createdAt: row.created_at,
  resolvedAt: row.resolved_at,
  resolvedBy: row.resolved_by_json === null ? null : ActorJson.read(row.resolved_by_json),
  resolutionNote: row.resolution_note,
  publishedRev: row.published_rev,
});

const decodeBlobText = (content: Uint8Array | string): string =>
  typeof content === "string" ? content : textDecoder.decode(content);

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

  // Untraced internal helpers covered by each public SkillStore.* span.
  const loadHierarchy = Effect.fnUntraced(function* (): Effect.fn.Return<ProductHierarchy, never> {
    if (Option.isNone(productStoreOption)) {
      return {
        hasStore: false,
        products: new Set<string>(),
        projectToProduct: new Map<string, string>(),
      };
    }
    const list = yield* productStoreOption.value.list.pipe(
      Effect.orElseSucceed(() => ({ products: [], revision: 0 })),
    );
    const products = new Set<string>();
    const projectToProduct = new Map<string, string>();
    for (const product of list.products) {
      products.add(product.slug);
      for (const project of product.projects) {
        projectToProduct.set(project.slug, product.slug);
      }
    }
    return { hasStore: true, products, projectToProduct };
  });

  const checkScopeExists = Effect.fnUntraced(function* (
    skillName: string,
    scope: MoorageSkillScope,
    hierarchy: ProductHierarchy,
  ) {
    if (!hierarchy.hasStore || scope.kind === "shared") return;
    if (scope.kind === "product" && !hierarchy.products.has(scope.slug)) {
      return yield* new MoorageSkillScopeViolationError({ skillName, reason: "product-missing" });
    }
    if (scope.kind === "project" && !hierarchy.projectToProduct.has(scope.slug)) {
      return yield* new MoorageSkillScopeViolationError({ skillName, reason: "project-missing" });
    }
  });

  const checkTargetExists = Effect.fnUntraced(function* (
    skillName: string,
    target: MoorageSkillBindingTarget,
    hierarchy: ProductHierarchy,
  ) {
    if (!hierarchy.hasStore || target.kind === "everywhere") return;
    if (target.kind === "product" && !hierarchy.products.has(target.slug)) {
      return yield* new MoorageSkillScopeViolationError({ skillName, reason: "product-missing" });
    }
    if (target.kind === "project" && !hierarchy.projectToProduct.has(target.slug)) {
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
  `.pipe(Effect.map(([row]) => row?.list_revision ?? 0));

  const bumpListRevision = Effect.gen(function* () {
    yield* sql`UPDATE skill_state SET list_revision = list_revision + 1 WHERE id = 1`;
    return yield* listRevision;
  });

  const committing = <A, E>(
    body: Effect.Effect<{ readonly value: A; readonly notify: boolean }, E | SqlError.SqlError>,
  ): Effect.Effect<A, Exclude<E, SqlError.SqlError> | MoorageSkillUnavailableError> =>
    Effect.gen(function* () {
      const outcome = yield* sql.withTransaction(
        Effect.gen(function* () {
          const result = yield* body;
          const revision = result.notify ? yield* bumpListRevision : null;
          return { value: result.value, revision };
        }),
      );
      if (outcome.revision !== null) {
        yield* PubSub.publish(changed, { revision: outcome.revision });
      }
      return outcome.value;
    }).pipe(mapSqlErrors) as Effect.Effect<
      A,
      Exclude<E, SqlError.SqlError> | MoorageSkillUnavailableError
    >;

  const findSkill = Effect.fnUntraced(function* (name: string) {
    const [row] = yield* sql<SkillRow>`
      SELECT * FROM skills WHERE name = ${name}
    `;
    return row;
  });

  const requireSkill = Effect.fnUntraced(function* (skillName: string) {
    const row = yield* findSkill(skillName);
    if (!row) return yield* new MoorageSkillNotFoundError({ skillName });
    return row;
  });

  const readFilesForRevision = Effect.fnUntraced(function* (name: string, rev: number) {
    const rows = yield* sql<RevisionFileRow>`
      SELECT rf.path, rf.executable, b.content
      FROM skill_revision_files rf
      JOIN skill_blobs b ON b.digest = rf.blob_digest
      WHERE rf.skill_name = ${name} AND rf.rev = ${rev}
      ORDER BY rf.path ASC
    `;
    return rows.map((row): MoorageSkillFile => ({
      path: row.path,
      text: decodeBlobText(row.content),
      executable: row.executable === 1,
    }));
  });

  const insertRevision = Effect.fnUntraced(function* (input: {
    readonly skillName: string;
    readonly rev: number;
    readonly bundle: ValidatedSkillBundle;
    readonly actor: MoorageWorkActor;
    readonly note: string;
    readonly createdAt: number;
    readonly reviewedAt: number | null;
    readonly reviewedBy: MoorageWorkActor | null;
  }) {
    yield* sql`
      INSERT INTO skill_revisions ${sql.insert({
        skill_name: input.skillName,
        rev: input.rev,
        digest: input.bundle.digest,
        description: input.bundle.description,
        file_count: input.bundle.files.length,
        total_bytes: input.bundle.totalBytes,
        has_scripts: input.bundle.hasScripts ? 1 : 0,
        notices_json: NoticesJson.write(input.bundle.notices),
        actor_json: ActorJson.write(input.actor),
        note: input.note,
        created_at: input.createdAt,
        reviewed_at: input.reviewedAt,
        reviewed_by_json: input.reviewedBy === null ? null : ActorJson.write(input.reviewedBy),
      })}
    `;
    for (const file of input.bundle.files) {
      yield* sql`
        INSERT OR IGNORE INTO skill_blobs (digest, content, byte_length)
        VALUES (${file.blobDigest}, ${file.bytes}, ${file.bytes.byteLength})
      `;
      yield* sql`
        INSERT INTO skill_revision_files ${sql.insert({
          skill_name: input.skillName,
          rev: input.rev,
          path: file.path,
          blob_digest: file.blobDigest,
          executable: file.executable ? 1 : 0,
        })}
      `;
    }
  });

  const buildSummary = (
    row: SkillRow,
    headRevRow: RevisionRow | undefined,
    bindings: ReadonlyArray<MoorageSkillBinding>,
    pendingProposalCount: number,
  ): MoorageSkillSummary => ({
    name: row.name,
    description: row.description,
    scope: scopeFromRow(row.scope_kind, row.scope_slug),
    headRev: row.head_rev,
    headDigest: row.head_digest,
    revision: row.revision,
    fileCount: headRevRow?.file_count ?? 1,
    totalBytes: headRevRow?.total_bytes ?? 0,
    hasScripts: headRevRow?.has_scripts === 1,
    retiredAt: row.retired_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    bindings,
    pendingProposalCount,
    notices: headRevRow ? NoticesJson.read(headRevRow.notices_json) : [],
  });

  const loadDetailTx = Effect.fnUntraced(function* (name: string) {
    const row = yield* requireSkill(name);
    const revisionRows = yield* sql<RevisionRow>`
      SELECT * FROM skill_revisions WHERE skill_name = ${name} ORDER BY rev DESC
    `;
    const bindingRows = yield* sql<BindingRow>`
      SELECT * FROM skill_bindings WHERE skill_name = ${name}
      ORDER BY target_kind ASC, target_slug ASC
    `;
    const proposalRows = yield* sql<ProposalRow>`
      SELECT * FROM skill_proposals WHERE skill_name = ${name}
      ORDER BY created_at DESC
    `;
    const headFiles = yield* readFilesForRevision(name, row.head_rev);
    const headRevRow = revisionRows.find((rev) => rev.rev === row.head_rev);
    const pendingProposalCount = proposalRows.filter((p) => p.status === "pending").length;
    const summary = buildSummary(row, headRevRow, bindingRows.map(bindingOf), pendingProposalCount);
    return {
      skill: summary,
      revisions: revisionRows.map(revisionSummaryOf),
      headFiles,
      proposals: proposalRows.map(proposalOf),
    } satisfies MoorageSkillDetail;
  });

  const list = Effect.fn("SkillStore.list")((input?: MoorageSkillsListInput) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const revision = yield* listRevision;
          const skillRows = yield* sql<SkillRow>`
            SELECT * FROM skills ORDER BY name ASC
          `;
          const headRows = yield* sql<RevisionRow>`
            SELECT r.*
            FROM skill_revisions r
            JOIN skills s ON s.name = r.skill_name AND s.head_rev = r.rev
          `;
          const bindingRows = yield* sql<BindingRow>`
            SELECT * FROM skill_bindings ORDER BY skill_name ASC, target_kind ASC, target_slug ASC
          `;
          const pendingRows = yield* sql<{ readonly skill_name: string; readonly count: number }>`
            SELECT skill_name, COUNT(*) AS count
            FROM skill_proposals
            WHERE status = 'pending'
            GROUP BY skill_name
          `;
          const totalPendingRow = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM skill_proposals WHERE status = 'pending'
          `;

          const headByName = new Map(headRows.map((row) => [row.skill_name, row]));
          const bindingsByName = new Map<string, Array<MoorageSkillBinding>>();
          for (const row of bindingRows) {
            const listForSkill = bindingsByName.get(row.skill_name) ?? [];
            listForSkill.push(bindingOf(row));
            bindingsByName.set(row.skill_name, listForSkill);
          }
          const pendingByName = new Map(pendingRows.map((row) => [row.skill_name, row.count]));

          const query = input?.query?.trim().toLowerCase() ?? "";
          const includeRetired = input?.includeRetired ?? false;
          const summaries: Array<MoorageSkillSummary> = [];

          for (const row of skillRows) {
            if (!includeRetired && row.retired_at !== null) continue;
            if (input?.scope) {
              const scopeCols = scopeColumns(input.scope);
              if (
                row.scope_kind !== scopeCols.scope_kind ||
                row.scope_slug !== scopeCols.scope_slug
              ) {
                continue;
              }
            }
            if (
              query.length > 0 &&
              !row.name.toLowerCase().includes(query) &&
              !row.description.toLowerCase().includes(query)
            ) {
              continue;
            }
            summaries.push(
              buildSummary(
                row,
                headByName.get(row.name),
                bindingsByName.get(row.name) ?? [],
                pendingByName.get(row.name) ?? 0,
              ),
            );
          }

          return {
            revision,
            skills: summaries,
            pendingProposals: totalPendingRow[0]?.count ?? 0,
          } satisfies MoorageSkillsList;
        }),
      )
      .pipe(mapSqlErrors),
  );

  const changes: SkillStore["Service"]["changes"] = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(changed);
      const revision = yield* listRevision;
      return Stream.concat(Stream.make({ revision }), Stream.fromSubscription(subscription));
    }).pipe(mapSqlErrors),
  );

  const get = Effect.fn("SkillStore.get")((name: string) =>
    sql.withTransaction(loadDetailTx(name)).pipe(mapSqlErrors),
  );

  const getRevision = Effect.fn("SkillStore.getRevision")(
    (input: { readonly name: string; readonly rev: number }) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireSkill(input.name);
            const [revRow] = yield* sql<RevisionRow>`
              SELECT * FROM skill_revisions
              WHERE skill_name = ${input.name} AND rev = ${input.rev}
            `;
            if (!revRow) {
              return yield* new MoorageSkillScopeViolationError({
                skillName: input.name,
                reason: "revision-missing",
              });
            }
            const files = yield* readFilesForRevision(input.name, input.rev);
            return {
              name: input.name,
              rev: revRow.rev,
              digest: revRow.digest,
              description: revRow.description,
              files,
              notices: NoticesJson.read(revRow.notices_json),
              actor: ActorJson.read(revRow.actor_json),
              note: revRow.note,
              createdAt: revRow.created_at,
            } satisfies MoorageSkillRevisionDetail;
          }),
        )
        .pipe(mapSqlErrors),
  );

  const readRevisionFiles = Effect.fn("SkillStore.readRevisionFiles")((name: string, rev: number) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireSkill(name);
          const [revRow] = yield* sql<{ readonly rev: number }>`
              SELECT rev FROM skill_revisions WHERE skill_name = ${name} AND rev = ${rev}
            `;
          if (!revRow) {
            return yield* new MoorageSkillScopeViolationError({
              skillName: name,
              reason: "revision-missing",
            });
          }
          return yield* readFilesForRevision(name, rev);
        }),
      )
      .pipe(mapSqlErrors),
  );

  const create = Effect.fn("SkillStore.create")(
    (input: MoorageSkillCreateInput, by: MoorageWorkActor) =>
      Effect.gen(function* () {
        yield* requirePerson(input.name, by);
        const hierarchy = yield* loadHierarchy();
        yield* checkScopeExists(input.name, input.scope, hierarchy);
        const bundle = yield* validateSkillBundle({
          skillName: input.name,
          files: input.files,
          descriptionOverride: input.description,
        });
        const now = yield* Clock.currentTimeMillis;

        return yield* committing(
          Effect.gen(function* () {
            const existing = yield* findSkill(input.name);
            if (existing) {
              return yield* new MoorageSkillNameTakenError({ skillName: input.name });
            }
            const scopeCols = scopeColumns(input.scope);
            yield* sql`
              INSERT INTO skills ${sql.insert({
                name: input.name,
                scope_kind: scopeCols.scope_kind,
                scope_slug: scopeCols.scope_slug,
                description: bundle.description,
                head_rev: 1,
                head_digest: bundle.digest,
                revision: 1,
                retired_at: null,
                created_at: now,
                updated_at: now,
              })}
            `;
            yield* insertRevision({
              skillName: input.name,
              rev: 1,
              bundle,
              actor: by,
              note: input.note ?? "Initial revision",
              createdAt: now,
              reviewedAt: now,
              reviewedBy: by,
            });
            const defaultTarget = targetColumns(defaultTargetForScope(input.scope));
            yield* sql`
              INSERT INTO skill_bindings ${sql.insert({
                skill_name: input.name,
                target_kind: defaultTarget.target_kind,
                target_slug: defaultTarget.target_slug,
                mode: input.initialMode ?? "listed",
                pinned_rev: null,
                revision: 1,
                updated_at: now,
              })}
            `;
            return { value: yield* loadDetailTx(input.name), notify: true };
          }),
        );
      }),
  );

  const publish = Effect.fn("SkillStore.publish")(
    (input: MoorageSkillPublishInput, by: MoorageWorkActor) =>
      Effect.gen(function* () {
        yield* requirePerson(input.name, by);
        const now = yield* Clock.currentTimeMillis;

        return yield* committing(
          Effect.gen(function* () {
            const skill = yield* requireSkill(input.name);
            if (skill.retired_at !== null) {
              return yield* new MoorageSkillRetiredError({ skillName: input.name });
            }
            if (skill.revision !== input.expectedRevision) {
              return yield* new MoorageSkillRevisionConflictError({
                skillName: input.name,
                expectedRevision: input.expectedRevision,
                actualRevision: skill.revision,
              });
            }
            const currentFiles = yield* readFilesForRevision(input.name, skill.head_rev);
            const nextFiles = yield* applyBundleChanges(currentFiles, input.changes);
            const bundle = yield* validateSkillBundle({
              skillName: input.name,
              files: nextFiles,
              descriptionOverride: input.description,
            });

            if (bundle.digest === skill.head_digest && bundle.description === skill.description) {
              const unchanged: MoorageSkillPublishResult = {
                detail: yield* loadDetailTx(input.name),
                changed: false,
              };
              return { value: unchanged, notify: false };
            }

            const nextRev = skill.head_rev + 1;
            yield* sql`
              UPDATE skills SET
                description = ${bundle.description},
                head_rev = ${nextRev},
                head_digest = ${bundle.digest},
                revision = revision + 1,
                updated_at = ${now}
              WHERE name = ${input.name}
            `;
            yield* insertRevision({
              skillName: input.name,
              rev: nextRev,
              bundle,
              actor: by,
              note: input.note ?? "",
              createdAt: now,
              reviewedAt: now,
              reviewedBy: by,
            });
            const published: MoorageSkillPublishResult = {
              detail: yield* loadDetailTx(input.name),
              changed: true,
            };
            return { value: published, notify: true };
          }),
        );
      }),
  );

  const setBinding = Effect.fn("SkillStore.setBinding")(
    (input: MoorageSkillSetBindingInput, by: MoorageWorkActor) =>
      Effect.gen(function* () {
        yield* requirePerson(input.name, by);
        const hierarchy = yield* loadHierarchy();
        yield* checkTargetExists(input.name, input.target, hierarchy);
        const now = yield* Clock.currentTimeMillis;

        return yield* committing(
          Effect.gen(function* () {
            const skill = yield* requireSkill(input.name);
            const scope = scopeFromRow(skill.scope_kind, skill.scope_slug);
            if (!targetFitsScope(input.target, scope, hierarchy)) {
              return yield* new MoorageSkillScopeViolationError({
                skillName: input.name,
                reason: "target-above-scope",
              });
            }
            if (input.pinnedRev !== null) {
              const [revRow] = yield* sql<{ readonly rev: number }>`
                SELECT rev FROM skill_revisions
                WHERE skill_name = ${input.name} AND rev = ${input.pinnedRev}
              `;
              if (!revRow) {
                return yield* new MoorageSkillScopeViolationError({
                  skillName: input.name,
                  reason: "revision-missing",
                });
              }
            }
            const cols = targetColumns(input.target);
            const [existingBinding] = yield* sql<BindingRow>`
              SELECT * FROM skill_bindings
              WHERE skill_name = ${input.name}
                AND target_kind = ${cols.target_kind}
                AND target_slug = ${cols.target_slug}
            `;
            if (
              input.expectedRevision !== undefined &&
              existingBinding !== undefined &&
              existingBinding.revision !== input.expectedRevision
            ) {
              return yield* new MoorageSkillRevisionConflictError({
                skillName: input.name,
                expectedRevision: input.expectedRevision,
                actualRevision: existingBinding.revision,
              });
            }
            if (existingBinding) {
              yield* sql`
                UPDATE skill_bindings SET
                  mode = ${input.mode},
                  pinned_rev = ${input.pinnedRev},
                  revision = revision + 1,
                  updated_at = ${now}
                WHERE skill_name = ${input.name}
                  AND target_kind = ${cols.target_kind}
                  AND target_slug = ${cols.target_slug}
              `;
            } else {
              yield* sql`
                INSERT INTO skill_bindings ${sql.insert({
                  skill_name: input.name,
                  target_kind: cols.target_kind,
                  target_slug: cols.target_slug,
                  mode: input.mode,
                  pinned_rev: input.pinnedRev,
                  revision: 1,
                  updated_at: now,
                })}
              `;
            }
            yield* sql`
              UPDATE skills SET revision = revision + 1, updated_at = ${now}
              WHERE name = ${input.name}
            `;
            return { value: yield* loadDetailTx(input.name), notify: true };
          }),
        );
      }),
  );

  const resetBinding = Effect.fn("SkillStore.resetBinding")(
    (input: MoorageSkillResetBindingInput, by: MoorageWorkActor) =>
      Effect.gen(function* () {
        yield* requirePerson(input.name, by);
        const now = yield* Clock.currentTimeMillis;

        return yield* committing(
          Effect.gen(function* () {
            yield* requireSkill(input.name);
            const cols = targetColumns(input.target);
            const [existingBinding] = yield* sql<BindingRow>`
              SELECT * FROM skill_bindings
              WHERE skill_name = ${input.name}
                AND target_kind = ${cols.target_kind}
                AND target_slug = ${cols.target_slug}
            `;
            if (!existingBinding) {
              return { value: yield* loadDetailTx(input.name), notify: false };
            }
            if (
              input.expectedRevision !== undefined &&
              existingBinding.revision !== input.expectedRevision
            ) {
              return yield* new MoorageSkillRevisionConflictError({
                skillName: input.name,
                expectedRevision: input.expectedRevision,
                actualRevision: existingBinding.revision,
              });
            }
            yield* sql`
              DELETE FROM skill_bindings
              WHERE skill_name = ${input.name}
                AND target_kind = ${cols.target_kind}
                AND target_slug = ${cols.target_slug}
            `;
            yield* sql`
              UPDATE skills SET revision = revision + 1, updated_at = ${now}
              WHERE name = ${input.name}
            `;
            return { value: yield* loadDetailTx(input.name), notify: true };
          }),
        );
      }),
  );

  const setScope = Effect.fn("SkillStore.setScope")(
    (input: MoorageSkillSetScopeInput, by: MoorageWorkActor) =>
      Effect.gen(function* () {
        yield* requirePerson(input.name, by);
        const hierarchy = yield* loadHierarchy();
        yield* checkScopeExists(input.name, input.scope, hierarchy);
        const now = yield* Clock.currentTimeMillis;

        return yield* committing(
          Effect.gen(function* () {
            const skill = yield* requireSkill(input.name);
            if (skill.revision !== input.expectedRevision) {
              return yield* new MoorageSkillRevisionConflictError({
                skillName: input.name,
                expectedRevision: input.expectedRevision,
                actualRevision: skill.revision,
              });
            }
            const bindings = yield* sql<BindingRow>`
              SELECT * FROM skill_bindings WHERE skill_name = ${input.name}
            `;
            const blockingTargets = bindings
              .map((row) => targetFromRow(row.target_kind, row.target_slug))
              .filter((target) => !targetFitsScope(target, input.scope, hierarchy));
            if (blockingTargets.length > 0) {
              return yield* new MoorageSkillScopeViolationError({
                skillName: input.name,
                reason: "bindings-above-new-scope",
                blockingTargets,
              });
            }
            const cols = scopeColumns(input.scope);
            yield* sql`
              UPDATE skills SET
                scope_kind = ${cols.scope_kind},
                scope_slug = ${cols.scope_slug},
                revision = revision + 1,
                updated_at = ${now}
              WHERE name = ${input.name}
            `;
            return { value: yield* loadDetailTx(input.name), notify: true };
          }),
        );
      }),
  );

  const retire = Effect.fn("SkillStore.retire")(
    (input: MoorageSkillLifecycleInput, by: MoorageWorkActor) =>
      Effect.gen(function* () {
        yield* requirePerson(input.name, by);
        const now = yield* Clock.currentTimeMillis;

        return yield* committing(
          Effect.gen(function* () {
            const skill = yield* requireSkill(input.name);
            if (skill.revision !== input.expectedRevision) {
              return yield* new MoorageSkillRevisionConflictError({
                skillName: input.name,
                expectedRevision: input.expectedRevision,
                actualRevision: skill.revision,
              });
            }
            if (skill.retired_at !== null) {
              return { value: yield* loadDetailTx(input.name), notify: false };
            }
            yield* sql`
              UPDATE skills SET
                retired_at = ${now},
                revision = revision + 1,
                updated_at = ${now}
              WHERE name = ${input.name}
            `;
            return { value: yield* loadDetailTx(input.name), notify: true };
          }),
        );
      }),
  );

  const unretire = Effect.fn("SkillStore.unretire")(
    (input: MoorageSkillLifecycleInput, by: MoorageWorkActor) =>
      Effect.gen(function* () {
        yield* requirePerson(input.name, by);
        const now = yield* Clock.currentTimeMillis;

        return yield* committing(
          Effect.gen(function* () {
            const skill = yield* requireSkill(input.name);
            if (skill.revision !== input.expectedRevision) {
              return yield* new MoorageSkillRevisionConflictError({
                skillName: input.name,
                expectedRevision: input.expectedRevision,
                actualRevision: skill.revision,
              });
            }
            if (skill.retired_at === null) {
              return { value: yield* loadDetailTx(input.name), notify: false };
            }
            yield* sql`
              UPDATE skills SET
                retired_at = NULL,
                revision = revision + 1,
                updated_at = ${now}
              WHERE name = ${input.name}
            `;
            return { value: yield* loadDetailTx(input.name), notify: true };
          }),
        );
      }),
  );

  const propose = Effect.fn("SkillStore.propose")(
    (input: SkillProposeInput, by: MoorageWorkActor) =>
      Effect.gen(function* () {
        const hierarchy = yield* loadHierarchy();
        const now = yield* Clock.currentTimeMillis;
        const idBytes = yield* random.randomBytes(8);
        const proposalId = `sp_${Buffer.from(idBytes).toString("hex")}`;

        return yield* committing(
          Effect.gen(function* () {
            const existing = yield* findSkill(input.name);
            const isNew = input.baseRevision === undefined;

            if (isNew) {
              if (existing) {
                return yield* new MoorageSkillNameTakenError({ skillName: input.name });
              }
              const targetScope: MoorageSkillScope = input.scope ?? { kind: "shared" };
              yield* checkScopeExists(input.name, targetScope, hierarchy);
              const nextFiles = yield* applyBundleChanges([], input.changes);
              const bundle = yield* validateSkillBundle({
                skillName: input.name,
                files: nextFiles,
                descriptionOverride: input.description,
              });
              const scopeCols = scopeColumns(targetScope);
              yield* sql`
                INSERT INTO skill_proposals ${sql.insert({
                  id: proposalId,
                  skill_name: input.name,
                  is_new: 1,
                  base_revision: null,
                  scope_kind: scopeCols.scope_kind,
                  scope_slug: scopeCols.scope_slug,
                  description: bundle.description,
                  note: input.note ?? "",
                  digest: bundle.digest,
                  files_json: FilesJson.write(
                    bundle.files.map(({ path, text, executable }) => ({ path, text, executable })),
                  ),
                  notices_json: NoticesJson.write(bundle.notices),
                  has_scripts: bundle.hasScripts ? 1 : 0,
                  touches_allowed_tools: bundle.touchesAllowedTools ? 1 : 0,
                  actor_json: ActorJson.write(by),
                  status: "pending",
                  created_at: now,
                  resolved_at: null,
                  resolved_by_json: null,
                  resolution_note: "",
                  published_rev: null,
                })}
              `;
              const [proposalRow] = yield* sql<ProposalRow>`
                SELECT * FROM skill_proposals WHERE id = ${proposalId}
              `;
              return {
                value: {
                  status: "pending",
                  proposal: proposalOf(proposalRow!),
                } satisfies SkillProposeResult,
                notify: true,
              };
            }

            if (!existing) {
              return yield* new MoorageSkillNotFoundError({ skillName: input.name });
            }
            if (existing.retired_at !== null) {
              return yield* new MoorageSkillRetiredError({ skillName: input.name });
            }
            if (input.baseRevision !== existing.head_rev) {
              return yield* new MoorageSkillRevisionConflictError({
                skillName: input.name,
                expectedRevision: input.baseRevision,
                actualRevision: existing.head_rev,
              });
            }

            const currentFiles = yield* readFilesForRevision(input.name, existing.head_rev);
            const nextFiles = yield* applyBundleChanges(currentFiles, input.changes);
            const bundle = yield* validateSkillBundle({
              skillName: input.name,
              files: nextFiles,
              descriptionOverride: input.description,
            });
            const scopeCols = {
              scope_kind: existing.scope_kind,
              scope_slug: existing.scope_slug,
            };

            yield* sql`
              INSERT INTO skill_proposals ${sql.insert({
                id: proposalId,
                skill_name: input.name,
                is_new: 0,
                base_revision: existing.head_rev,
                scope_kind: scopeCols.scope_kind,
                scope_slug: scopeCols.scope_slug,
                description: bundle.description,
                note: input.note ?? "",
                digest: bundle.digest,
                files_json: FilesJson.write(
                  bundle.files.map(({ path, text, executable }) => ({ path, text, executable })),
                ),
                notices_json: NoticesJson.write(bundle.notices),
                has_scripts: bundle.hasScripts ? 1 : 0,
                touches_allowed_tools: bundle.touchesAllowedTools ? 1 : 0,
                actor_json: ActorJson.write(by),
                status: "pending",
                created_at: now,
                resolved_at: null,
                resolved_by_json: null,
                resolution_note: "",
                published_rev: null,
              })}
            `;
            const [proposalRow] = yield* sql<ProposalRow>`
              SELECT * FROM skill_proposals WHERE id = ${proposalId}
            `;
            return {
              value: {
                status: "pending",
                proposal: proposalOf(proposalRow!),
              } satisfies SkillProposeResult,
              notify: true,
            };
          }),
        );
      }),
  );

  const listProposals = Effect.fn("SkillStore.listProposals")(
    (input?: MoorageSkillProposalsListInput) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<ProposalRow>`
              SELECT * FROM skill_proposals ORDER BY created_at DESC
            `;
            const filtered = rows.filter(
              (row) =>
                (input?.name === undefined || row.skill_name === input.name) &&
                (input?.status === undefined || row.status === input.status),
            );
            return { proposals: filtered.map(proposalOf) } satisfies MoorageSkillProposalsList;
          }),
        )
        .pipe(mapSqlErrors),
  );

  const approveProposal = Effect.fn("SkillStore.approveProposal")(
    (input: MoorageSkillProposalDecisionInput, by: MoorageWorkActor) =>
      Effect.gen(function* () {
        if (by.type !== "person") {
          return yield* new MoorageSkillScopeViolationError({
            skillName: "proposal",
            reason: "agent-not-allowed",
          });
        }
        const hierarchy = yield* loadHierarchy();
        const now = yield* Clock.currentTimeMillis;

        return yield* committing(
          Effect.gen(function* () {
            const [proposalRow] = yield* sql<ProposalRow>`
              SELECT * FROM skill_proposals WHERE id = ${input.proposalId}
            `;
            if (!proposalRow) {
              return yield* new MoorageSkillProposalNotFoundError({
                proposalId: input.proposalId,
              });
            }
            if (proposalRow.status !== "pending") {
              return yield* new MoorageSkillScopeViolationError({
                skillName: proposalRow.skill_name,
                reason: "proposal-not-pending",
              });
            }

            const files = FilesJson.read(proposalRow.files_json);
            const bundle = yield* validateSkillBundle({
              skillName: proposalRow.skill_name,
              files,
              descriptionOverride: proposalRow.description,
            });
            const proposalActor = ActorJson.read(proposalRow.actor_json);
            const scope = scopeFromRow(proposalRow.scope_kind, proposalRow.scope_slug);

            let publishedRev: number;
            if (proposalRow.is_new === 1) {
              yield* checkScopeExists(proposalRow.skill_name, scope, hierarchy);
              const existing = yield* findSkill(proposalRow.skill_name);
              if (existing) {
                return yield* new MoorageSkillNameTakenError({ skillName: proposalRow.skill_name });
              }
              publishedRev = 1;
              yield* sql`
                INSERT INTO skills ${sql.insert({
                  name: proposalRow.skill_name,
                  scope_kind: proposalRow.scope_kind,
                  scope_slug: proposalRow.scope_slug,
                  description: bundle.description,
                  head_rev: 1,
                  head_digest: bundle.digest,
                  revision: 1,
                  retired_at: null,
                  created_at: now,
                  updated_at: now,
                })}
              `;
              yield* insertRevision({
                skillName: proposalRow.skill_name,
                rev: 1,
                bundle,
                actor: proposalActor,
                note: proposalRow.note || "Approved proposal",
                createdAt: now,
                reviewedAt: now,
                reviewedBy: by,
              });
              const defaultTarget = targetColumns(defaultTargetForScope(scope));
              yield* sql`
                INSERT INTO skill_bindings ${sql.insert({
                  skill_name: proposalRow.skill_name,
                  target_kind: defaultTarget.target_kind,
                  target_slug: defaultTarget.target_slug,
                  mode: "listed",
                  pinned_rev: null,
                  revision: 1,
                  updated_at: now,
                })}
              `;
            } else {
              const skill = yield* requireSkill(proposalRow.skill_name);
              if (skill.retired_at !== null) {
                return yield* new MoorageSkillRetiredError({ skillName: proposalRow.skill_name });
              }
              if (
                proposalRow.base_revision !== null &&
                skill.head_rev !== proposalRow.base_revision
              ) {
                return yield* new MoorageSkillRevisionConflictError({
                  skillName: proposalRow.skill_name,
                  expectedRevision: proposalRow.base_revision,
                  actualRevision: skill.head_rev,
                });
              }
              publishedRev = skill.head_rev + 1;
              yield* sql`
                UPDATE skills SET
                  description = ${bundle.description},
                  head_rev = ${publishedRev},
                  head_digest = ${bundle.digest},
                  revision = revision + 1,
                  updated_at = ${now}
                WHERE name = ${proposalRow.skill_name}
              `;
              yield* insertRevision({
                skillName: proposalRow.skill_name,
                rev: publishedRev,
                bundle,
                actor: proposalActor,
                note: proposalRow.note || "Approved proposal",
                createdAt: now,
                reviewedAt: now,
                reviewedBy: by,
              });
            }

            yield* sql`
              UPDATE skill_proposals SET
                status = 'approved',
                resolved_at = ${now},
                resolved_by_json = ${ActorJson.write(by)},
                resolution_note = ${input.note ?? ""},
                published_rev = ${publishedRev}
              WHERE id = ${input.proposalId}
            `;
            const [updatedProposal] = yield* sql<ProposalRow>`
              SELECT * FROM skill_proposals WHERE id = ${input.proposalId}
            `;
            const detail = yield* loadDetailTx(proposalRow.skill_name);
            return {
              value: {
                proposal: proposalOf(updatedProposal!),
                detail,
              } satisfies MoorageSkillProposalApproveResult,
              notify: true,
            };
          }),
        );
      }),
  );

  // Shared helper called inside rejectProposal and withdrawProposal spans.
  const rejectOrWithdraw = Effect.fnUntraced(function* (
    status: "rejected" | "withdrawn",
    input: MoorageSkillProposalDecisionInput,
    by: MoorageWorkActor,
  ) {
    if (status === "rejected" && by.type !== "person") {
      return yield* new MoorageSkillScopeViolationError({
        skillName: "proposal",
        reason: "agent-not-allowed",
      });
    }
    const now = yield* Clock.currentTimeMillis;

    return yield* committing(
      Effect.gen(function* () {
        const [proposalRow] = yield* sql<ProposalRow>`
          SELECT * FROM skill_proposals WHERE id = ${input.proposalId}
        `;
        if (!proposalRow) {
          return yield* new MoorageSkillProposalNotFoundError({
            proposalId: input.proposalId,
          });
        }
        if (proposalRow.status !== "pending") {
          return yield* new MoorageSkillScopeViolationError({
            skillName: proposalRow.skill_name,
            reason: "proposal-not-pending",
          });
        }
        if (status === "withdrawn" && by.type === "agent") {
          const ownerActor = ActorJson.read(proposalRow.actor_json);
          const sameThread =
            ownerActor.type === "agent" &&
            ownerActor.thread !== undefined &&
            by.thread !== undefined &&
            ownerActor.thread.environmentId === by.thread.environmentId &&
            ownerActor.thread.threadId === by.thread.threadId;
          if (!sameThread) {
            return yield* new MoorageSkillScopeViolationError({
              skillName: proposalRow.skill_name,
              reason: "agent-not-allowed",
            });
          }
        }
        yield* sql`
          UPDATE skill_proposals SET
            status = ${status},
            resolved_at = ${now},
            resolved_by_json = ${ActorJson.write(by)},
            resolution_note = ${input.note ?? ""}
          WHERE id = ${input.proposalId}
        `;
        const [updated] = yield* sql<ProposalRow>`
          SELECT * FROM skill_proposals WHERE id = ${input.proposalId}
        `;
        return { value: proposalOf(updated!), notify: true };
      }),
    );
  });

  const rejectProposal = Effect.fn("SkillStore.rejectProposal")(
    (input: MoorageSkillProposalDecisionInput, by: MoorageWorkActor) =>
      rejectOrWithdraw("rejected", input, by),
  );

  const withdrawProposal = Effect.fn("SkillStore.withdrawProposal")(
    (input: MoorageSkillProposalDecisionInput, by: MoorageWorkActor) =>
      rejectOrWithdraw("withdrawn", input, by),
  );

  const resolveForProject = Effect.fn("SkillStore.resolveForProject")((projectSlug: string) =>
    Effect.gen(function* () {
      const hierarchy = yield* loadHierarchy();
      const productSlug = hierarchy.projectToProduct.get(projectSlug) ?? null;

      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const skillRows = yield* sql<SkillRow>`
              SELECT * FROM skills ORDER BY name ASC
            `;
            const bindingRows = yield* sql<BindingRow>`
              SELECT * FROM skill_bindings
            `;
            const revisionRows = yield* sql<RevisionRow>`
              SELECT * FROM skill_revisions
            `;

            const bindingsBySkill = new Map<string, Array<BindingRow>>();
            for (const row of bindingRows) {
              const listForSkill = bindingsBySkill.get(row.skill_name) ?? [];
              listForSkill.push(row);
              bindingsBySkill.set(row.skill_name, listForSkill);
            }
            const revByKey = new Map(
              revisionRows.map((row) => [`${row.skill_name}\0${row.rev}`, row]),
            );

            const resolved: Array<MoorageResolvedSkill> = [];
            const brokenPins: Array<MoorageBrokenSkillPin> = [];

            for (const skill of skillRows) {
              if (skill.scope_kind === "project" && skill.scope_slug !== projectSlug) {
                continue;
              }
              if (
                skill.scope_kind === "product" &&
                (productSlug === null || skill.scope_slug !== productSlug)
              ) {
                continue;
              }

              const bindings = bindingsBySkill.get(skill.name) ?? [];
              const projectBinding = bindings.find(
                (b) => b.target_kind === "project" && b.target_slug === projectSlug,
              );
              const productBinding =
                productSlug === null
                  ? undefined
                  : bindings.find(
                      (b) => b.target_kind === "product" && b.target_slug === productSlug,
                    );
              const everywhereBinding = bindings.find((b) => b.target_kind === "everywhere");

              const winner = projectBinding ?? productBinding ?? everywhereBinding;
              if (!winner) continue;

              const winnerTarget = targetFromRow(winner.target_kind, winner.target_slug);

              // Retire always wins over pins, surfacing any broken pin so the UI can flag it.
              if (skill.retired_at !== null) {
                if (winner.pinned_rev !== null) {
                  brokenPins.push({
                    name: skill.name,
                    target: winnerTarget,
                    pinnedRev: winner.pinned_rev,
                    reason: "retired",
                  });
                }
                continue;
              }

              if (winner.mode === "off") continue;

              const effectiveRev = winner.pinned_rev ?? skill.head_rev;
              const revRow = revByKey.get(`${skill.name}\0${effectiveRev}`);
              if (!revRow) {
                if (winner.pinned_rev !== null) {
                  brokenPins.push({
                    name: skill.name,
                    target: winnerTarget,
                    pinnedRev: winner.pinned_rev,
                    reason: "missing-revision",
                  });
                }
                continue;
              }

              resolved.push({
                name: skill.name,
                description: revRow.description,
                scope: scopeFromRow(skill.scope_kind, skill.scope_slug),
                mode: winner.mode,
                effectiveRev,
                headRev: skill.head_rev,
                stalePin: winner.pinned_rev !== null && winner.pinned_rev !== skill.head_rev,
                digest: revRow.digest,
                hasScripts: revRow.has_scripts === 1,
                sourceTarget: winnerTarget,
              });
            }

            return {
              project: projectSlug,
              product: productSlug,
              setDigest: computeResolvedSetDigest(resolved),
              skills: resolved,
              brokenPins,
            } satisfies MoorageResolvedSkillSet;
          }),
        )
        .pipe(mapSqlErrors);
    }),
  );

  return SkillStore.of({
    list,
    changes,
    get,
    getRevision,
    readRevisionFiles,
    create,
    publish,
    setBinding,
    resetBinding,
    setScope,
    retire,
    unretire,
    propose,
    listProposals,
    approveProposal,
    rejectProposal,
    withdrawProposal,
    resolveForProject,
  });
});

export const layer = Layer.effect(SkillStore, make);
