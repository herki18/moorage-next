import { NonNegativeInt } from "@t3tools/contracts/baseSchemas";
import { MoorageCopyDigest } from "@t3tools/contracts/moorageCopies";
import { MoorageProductSlug } from "@t3tools/contracts/moorageProducts";
import { MoorageResolvedSkill, MoorageSkillFile } from "@t3tools/contracts/moorageSkills";
import { sortSkillFiles } from "@t3tools/shared/moorageSkillBundle";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { CopyReader } from "../copies/kinds.ts";
import { validateSkillBundle } from "./bundleValidation.ts";

// Apart from skillCopy.ts: the server's descriptor names the kinds, and that file's services need
// the descriptor.

export const SKILLS_COPY = "skills";

/** What a thread in each repository gets, already decided. */
const SkillsCopy = Schema.Struct({
  /** Each once, however many repositories have it. `blob` holds the files of that version. */
  skills: Schema.Array(Schema.Struct({ ...MoorageResolvedSkill.fields, blob: MoorageCopyDigest })),
  /** By repository key. A repository that is not in it belongs to no Project. */
  repositories: Schema.Record(
    Schema.String,
    Schema.Struct({
      project: MoorageProductSlug,
      product: Schema.NullOr(MoorageProductSlug),
      /** Places in `skills`. */
      skills: Schema.Array(NonNegativeInt),
    }),
  ),
});
export type SkillsCopy = typeof SkillsCopy.Type;

const CopyJson = Schema.fromJsonString(SkillsCopy);
const FilesJson = Schema.fromJsonString(Schema.Struct({ files: Schema.Array(MoorageSkillFile) }));
const decodeCopyJson = Schema.decodeEffect(CopyJson);
const encodeFilesJson = Schema.encodeEffect(FilesJson);
const decodeFilesJson = Schema.decodeEffect(FilesJson);

export class SkillsCopyInvalidError extends Schema.TaggedError<SkillsCopyInvalidError>()(
  "SkillsCopyInvalidError",
  { reason: Schema.Literals(["no-such-skill", "blob-not-named", "wrong-files"]) },
) {
  override get message(): string {
    switch (this.reason) {
      case "no-such-skill":
        return "The copy gives a repository a skill it does not hold.";
      case "blob-not-named":
        return "The copy names files it does not list as its own.";
      case "wrong-files":
        return "The files of a skill are not the ones its version has.";
    }
  }
}

export const encodeSkillsCopy = Schema.encodeEffect(CopyJson);
export const decodeSkillsCopy = Effect.fn("skillCopyFormat.decode")(function* (body: string) {
  const copy = yield* decodeCopyJson(body);
  for (const { skills } of Object.values(copy.repositories)) {
    if (skills.some((at) => at >= copy.skills.length))
      return yield* new SkillsCopyInvalidError({ reason: "no-such-skill" });
  }
  return copy;
});

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
export const encodeSkillFiles = (files: ReadonlyArray<MoorageSkillFile>) =>
  Effect.map(
    encodeFilesJson({
      files: sortSkillFiles(files).map(({ path, text, executable }) => ({
        path,
        text,
        executable,
      })),
    }),
    (json) => encoder.encode(json),
  );
export const decodeSkillFiles = (bytes: Uint8Array) =>
  Effect.map(decodeFilesJson(decoder.decode(bytes)), ({ files }) => files);

/** One broken skill refuses the whole copy, so the one in use stays whole. */
export const skillsCopyReader: CopyReader = {
  read: decodeSkillsCopy,
  checkBlobs: Effect.fn("skillCopyFormat.checkBlobs")(function* ({ body, named, checked, blob }) {
    const { skills } = yield* decodeSkillsCopy(body);
    for (const skill of skills) {
      if (!named.has(skill.blob))
        return yield* new SkillsCopyInvalidError({ reason: "blob-not-named" });
      if (checked.has(skill.blob)) continue;
      const files = yield* decodeSkillFiles(yield* blob(skill.blob));
      const bundle = yield* validateSkillBundle({ skillName: skill.name, files });
      if (bundle.digest !== skill.digest)
        return yield* new SkillsCopyInvalidError({ reason: "wrong-files" });
    }
  }),
};
