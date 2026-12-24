import {
  type MoorageResolvedSkill,
  type MoorageResolvedSkillSet,
  type MoorageSkillFile,
  MoorageSkillNotFoundError,
  MoorageSkillUnavailableError,
} from "@t3tools/contracts/moorageSkills";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ProductStore from "../products/ProductStore.ts";
import * as SkillStore from "./SkillStore.ts";

/** Where this server gets finished skill sets from: its own store, or a copy another server sent. */
export class SkillSource extends Context.Service<
  SkillSource,
  {
    /** The finished set for a repository, spelled as `checkoutKey` does; null where no Project has it. */
    readonly forRepository: (
      key: string,
    ) => Effect.Effect<MoorageResolvedSkillSet | null, MoorageSkillUnavailableError>;
    /** The files of one skill version of such a set. */
    readonly files: (
      skill: Pick<MoorageResolvedSkill, "name" | "effectiveRev" | "digest">,
    ) => Effect.Effect<
      ReadonlyArray<MoorageSkillFile>,
      MoorageSkillUnavailableError | MoorageSkillNotFoundError
    >;
    /** The content of one of those files that is not text. */
    readonly fileContent: (
      digest: string,
    ) => Effect.Effect<Uint8Array, MoorageSkillUnavailableError>;
    /** Set on a linked computer, which has no skills to give while `copy` is null. */
    readonly linked?: true;
    /** Null at home; where the copy came from on a linked computer. */
    readonly copy: Effect.Effect<{ readonly from: string; readonly confirmedAt: number } | null>;
    /** Once on subscribing, then each time a set may have changed. */
    readonly changes: Stream.Stream<void>;
  }
>()("t3/moorage/skills/SkillSource") {}

const makeHome = Effect.gen(function* () {
  const skills = yield* SkillStore.SkillStore;
  const products = yield* ProductStore.ProductStore;

  return SkillSource.of({
    forRepository: Effect.fn("SkillSource.forRepository")(function* (key) {
      const project = yield* products.projectOfRepository(key).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Could not read the Project of a repository.", { cause }),
        ),
        Effect.mapError(() => new MoorageSkillUnavailableError({ operation: "query" })),
      );
      return project === null ? null : yield* skills.resolveForProject(project.slug);
    }),
    files: Effect.fn("SkillSource.files")(({ name, effectiveRev }) =>
      skills.getRevision({ name, rev: effectiveRev }).pipe(
        Effect.map(({ files }) => files),
        Effect.catchTags({
          MoorageSkillScopeViolationError: () =>
            Effect.fail(new MoorageSkillNotFoundError({ skillName: name })),
        }),
      ),
    ),
    fileContent: Effect.fn("SkillSource.fileContent")((digest) =>
      skills.fileContent(digest).pipe(
        Effect.catchTags({
          MoorageSkillInvalidBundleError: (cause) =>
            Effect.logWarning("A file of a skill is not in the storage.", { digest, cause }).pipe(
              Effect.andThen(Effect.fail(new MoorageSkillUnavailableError({ operation: "query" }))),
            ),
        }),
      ),
    ),
    copy: Effect.succeed(null),
    changes: Stream.merge(
      Stream.map(skills.changes, () => undefined),
      Stream.map(products.changes, () => undefined),
    ).pipe(Stream.catchCause(() => Stream.empty)),
  });
});

export const layerHome = Layer.effect(SkillSource, makeHome);
