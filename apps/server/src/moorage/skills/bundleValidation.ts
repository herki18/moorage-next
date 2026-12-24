// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous SHA-256 over length-prefixed bundle records without async Digest overhead
import * as NodeCrypto from "node:crypto";
import {
  type MoorageSkillFile,
  type MoorageSkillFileChange,
  MoorageSkillInvalidBundleError,
  type MoorageSkillNotice,
  type MoorageSkillProposalWarning,
} from "@t3tools/contracts/moorageSkills";
import {
  checkSkillBundle,
  hiddenLines,
  normalizeSkillPath,
  normalizeSkillText,
  sortSkillFiles,
} from "@t3tools/shared/moorageSkillBundle";
import * as Effect from "effect/Effect";

export interface ValidatedSkillFile extends MoorageSkillFile {
  readonly bytes: Uint8Array;
  readonly blobDigest: string;
}

export interface ValidatedSkillBundle {
  readonly files: ReadonlyArray<ValidatedSkillFile>;
  readonly digest: string;
  readonly description: string;
  readonly totalBytes: number;
  readonly hasScripts: boolean;
  readonly notices: ReadonlyArray<MoorageSkillNotice>;
}

const compareAscii = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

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

export function computeBundleDigest(
  files: ReadonlyArray<{
    readonly path: string;
    readonly executable: boolean;
    readonly bytes: Uint8Array;
  }>,
): string {
  const sorted = [...files].sort((left, right) => compareAscii(left.path, right.path));
  const hash = NodeCrypto.createHash("sha256");
  const encoder = new TextEncoder();
  for (const file of sorted) {
    hash.update(
      lengthPrefixed([
        encoder.encode(file.path),
        new Uint8Array([file.executable ? 1 : 0]),
        file.bytes,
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
  const encoder = new TextEncoder();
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
export const applyBundleChanges = Effect.fnUntraced(function* (
  currentFiles: ReadonlyArray<MoorageSkillFile>,
  changes: ReadonlyArray<MoorageSkillFileChange>,
): Effect.fn.Return<ReadonlyArray<MoorageSkillFile>, MoorageSkillInvalidBundleError> {
  const byPath = new Map<string, MoorageSkillFile>();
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

    const existing = byPath.get(normalized);
    byPath.set(normalized, {
      path: normalized,
      text: change.text,
      executable: change.executable ?? existing?.executable ?? false,
    });
  }

  return sortSkillFiles([...byPath.values()]);
});

/** What is kept for these files: paths and line endings in one form, with their digests. */
export const validateSkillBundle = Effect.fnUntraced(function* (input: {
  readonly skillName: string;
  readonly files: ReadonlyArray<MoorageSkillFile>;
}): Effect.fn.Return<ValidatedSkillBundle, MoorageSkillInvalidBundleError> {
  const written = input.files.map((file) => {
    const path = normalizeSkillPath(file.path) ?? file.path;
    return { path, text: normalizeSkillText(path, file.text), executable: file.executable };
  });
  const check = checkSkillBundle(input.skillName, written);
  if (check.problem !== null) return yield* new MoorageSkillInvalidBundleError(check.problem);
  const encoder = new TextEncoder();
  const files = sortSkillFiles(written).map((file): ValidatedSkillFile => {
    const bytes = encoder.encode(file.text);
    return { ...file, bytes, blobDigest: sha256Bytes(bytes) };
  });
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
  if (
    next.some(
      (file) => file.path.startsWith("scripts/") && file.text !== before.get(file.path)?.text,
    )
  )
    warnings.push("scripts");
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
