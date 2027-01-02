// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous SHA-256 over length-prefixed bundle records without async Digest overhead
import * as NodeCrypto from "node:crypto";
import {
  type MoorageSkillFile,
  type MoorageSkillFileChange,
  type MoorageSkillFileData,
  MoorageSkillInvalidBundleError,
  type MoorageSkillNotice,
  type MoorageSkillProposalWarning,
} from "@t3tools/contracts/moorageSkills";
import {
  checkSkillBundle,
  compareAscii,
  hiddenLines,
  isSkillScript,
  normalizeSkillPath,
  normalizeSkillText,
  skillTextOf,
  sortSkillFiles,
} from "@t3tools/shared/moorageSkillBundle";
import * as Effect from "effect/Effect";

/** `content` is set for a file that is not text and may not be in the store yet. */
export interface SkillFileWithContent extends MoorageSkillFile {
  readonly content?: Uint8Array;
}

export interface ValidatedSkillFile extends MoorageSkillFile {
  readonly blobDigest: string;
  /** Null where the store has the content already. */
  readonly bytes: Uint8Array | null;
}

export interface ValidatedSkillBundle {
  readonly files: ReadonlyArray<ValidatedSkillFile>;
  readonly digest: string;
  readonly description: string;
  readonly totalBytes: number;
  readonly hasScripts: boolean;
  readonly notices: ReadonlyArray<MoorageSkillNotice>;
}

const lengthPrefixed = (chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
  const total = chunks.reduce((sum, chunk) => sum + 4 + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const chunk of chunks) {
    view.setUint32(offset, chunk.byteLength, false);
    offset += 4;
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

function sha256Bytes(bytes: Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

const encoder = new TextEncoder();

/** The same content is always the same file, whoever sent it: text is never kept as a binary. */
export function skillFileOf({
  path,
  data,
  executable,
}: MoorageSkillFileData): SkillFileWithContent {
  const text = skillTextOf(data);
  return text === null
    ? {
        path,
        text: "",
        executable,
        binary: { digest: sha256Bytes(data), bytes: data.byteLength },
        content: data,
      }
    : { path, text, executable };
}

export function computeBundleDigest(files: ReadonlyArray<MoorageSkillFile>): string {
  const hash = NodeCrypto.createHash("sha256");
  for (const { path, text, executable, binary } of sortSkillFiles(files)) {
    hash.update(
      lengthPrefixed([
        encoder.encode(path),
        new Uint8Array([(executable ? 1 : 0) + (binary === undefined ? 0 : 2)]),
        encoder.encode(binary === undefined ? text : binary.digest),
      ]),
    );
  }
  return hash.digest("hex");
}

export function computeResolvedSetDigest(
  entries: ReadonlyArray<{
    readonly name: string;
    readonly effectiveRev: number;
    readonly mode: string;
    readonly digest: string;
  }>,
): string {
  const sorted = [...entries].sort((left, right) => compareAscii(left.name, right.name));
  const hash = NodeCrypto.createHash("sha256");
  for (const entry of sorted) {
    hash.update(
      lengthPrefixed([
        encoder.encode(entry.name),
        encoder.encode(String(entry.effectiveRev)),
        encoder.encode(entry.mode),
        encoder.encode(entry.digest),
      ]),
    );
  }
  return hash.digest("hex");
}

// Pure bundle helper called inside SkillStore operation spans.
export const applyBundleChanges = Effect.fnUntraced(function* <E>(
  currentFiles: ReadonlyArray<MoorageSkillFile>,
  changes: ReadonlyArray<MoorageSkillFileChange>,
  /** Content the store has; null where it has none with that digest. */
  stored: (digest: string) => Effect.Effect<Uint8Array | null, E>,
): Effect.fn.Return<ReadonlyArray<SkillFileWithContent>, MoorageSkillInvalidBundleError | E> {
  const byPath = new Map<string, SkillFileWithContent>();
  for (const file of currentFiles) {
    byPath.set(file.path.normalize("NFC"), file);
  }

  for (const change of changes) {
    const normalized = normalizeSkillPath(change.path);
    if (normalized === null) {
      return yield* new MoorageSkillInvalidBundleError({
        path: change.path,
        reason: "invalid-path",
      });
    }

    if ("delete" in change) {
      if (normalized === "SKILL.md") {
        return yield* new MoorageSkillInvalidBundleError({
          path: normalized,
          reason: "cannot-delete-skill-md",
        });
      }
      if (!byPath.has(normalized)) {
        return yield* new MoorageSkillInvalidBundleError({
          path: normalized,
          reason: "file-not-found",
        });
      }
      byPath.delete(normalized);
      continue;
    }

    if ("replace" in change) {
      const existing = byPath.get(normalized);
      if (!existing) {
        return yield* new MoorageSkillInvalidBundleError({
          path: normalized,
          reason: "file-not-found",
        });
      }
      if (existing.binary !== undefined) {
        return yield* new MoorageSkillInvalidBundleError({
          path: normalized,
          reason: "replace-not-found",
        });
      }
      const old = normalizeSkillText(normalized, change.replace.old);
      const firstIndex = existing.text.indexOf(old);
      if (firstIndex === -1) {
        return yield* new MoorageSkillInvalidBundleError({
          path: normalized,
          reason: "replace-not-found",
        });
      }
      const secondIndex = existing.text.indexOf(old, firstIndex + old.length);
      if (secondIndex !== -1) {
        return yield* new MoorageSkillInvalidBundleError({
          path: normalized,
          reason: "replace-ambiguous",
        });
      }
      const nextText =
        existing.text.slice(0, firstIndex) +
        change.replace.new +
        existing.text.slice(firstIndex + old.length);
      byPath.set(normalized, {
        path: normalized,
        text: nextText,
        executable: change.executable ?? existing.executable,
      });
      continue;
    }

    const executable = change.executable ?? byPath.get(normalized)?.executable ?? false;
    if ("text" in change) {
      byPath.set(normalized, { path: normalized, text: change.text, executable });
      continue;
    }
    // Read again, not taken over: the sizes and what is text are for this server to say.
    const data = "data" in change ? change.data : yield* stored(change.binary.digest);
    if (data === null) {
      return yield* new MoorageSkillInvalidBundleError({
        path: normalized,
        reason: "file-not-found",
      });
    }
    byPath.set(normalized, skillFileOf({ path: normalized, data, executable }));
  }

  return sortSkillFiles([...byPath.values()]);
});

/**
 * What is kept for these files: paths and line endings in one form, with their digests. A file with
 * `binary` and no `content` must come from the store.
 */
export const validateSkillBundle = Effect.fnUntraced(function* (input: {
  readonly skillName: string;
  readonly files: ReadonlyArray<SkillFileWithContent>;
}): Effect.fn.Return<ValidatedSkillBundle, MoorageSkillInvalidBundleError> {
  const written = input.files.map((file): SkillFileWithContent => {
    const path = normalizeSkillPath(file.path) ?? file.path;
    return file.binary === undefined
      ? { path, text: normalizeSkillText(path, file.text), executable: file.executable }
      : { ...file, path };
  });
  const check = checkSkillBundle(input.skillName, written);
  if (check.problem !== null) return yield* new MoorageSkillInvalidBundleError(check.problem);
  const contents = new Map(written.map((file) => [file.path, file.content]));
  const files = sortSkillFiles(written).map(
    ({ path, text, executable, binary }): ValidatedSkillFile => {
      if (binary !== undefined) {
        const bytes = contents.get(path) ?? null;
        return { path, text, executable, binary, blobDigest: binary.digest, bytes };
      }
      const bytes = encoder.encode(text);
      return { path, text, executable, blobDigest: sha256Bytes(bytes), bytes };
    },
  );
  return {
    files,
    digest: computeBundleDigest(files),
    description: check.description,
    totalBytes: check.totalBytes,
    hasScripts: check.hasScripts,
    notices: check.notices,
  };
});

/** What a proposal adds or changes that can run by itself or that a person would not see. */
export function proposalWarnings(
  skillName: string,
  base: ReadonlyArray<MoorageSkillFile>,
  next: ReadonlyArray<MoorageSkillFile>,
): ReadonlyArray<MoorageSkillProposalWarning> {
  const before = new Map(base.map((file) => [file.path, file]));
  const was = checkSkillBundle(skillName, base);
  const is = checkSkillBundle(skillName, next);
  const warnings: Array<MoorageSkillProposalWarning> = [];
  const changed = (file: MoorageSkillFile) => {
    const was = before.get(file.path);
    return file.text !== was?.text || file.binary?.digest !== was.binary?.digest;
  };
  if (next.some((file) => isSkillScript(file) && changed(file))) warnings.push("scripts");
  if (next.some((file) => file.executable && !before.get(file.path)?.executable))
    warnings.push("executable");
  if (is.allowedTools !== null && is.allowedTools !== was.allowedTools)
    warnings.push("allowed-tools");
  if (is.commands !== null && is.commands !== was.commands) warnings.push("runs-commands");
  if (
    next.some((file) => {
      const known = new Set(hiddenLines(before.get(file.path)?.text ?? ""));
      return hiddenLines(file.text).some((line) => !known.has(line));
    })
  )
    warnings.push("hidden-characters");
  return warnings;
}
