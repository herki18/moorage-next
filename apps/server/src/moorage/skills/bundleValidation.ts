// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous SHA-256 over length-prefixed bundle records without async Digest overhead
import * as NodeCrypto from "node:crypto";
import {
  MOORAGE_SKILL_DESCRIPTION_MAX_LENGTH,
  MOORAGE_SKILL_MAX_BUNDLE_BYTES,
  MOORAGE_SKILL_MAX_FILES,
  MOORAGE_SKILL_MAX_FILE_BYTES,
  MOORAGE_SKILL_RECOMMENDED_MAX_LINES,
  type MoorageSkillFile,
  type MoorageSkillFileChange,
  MoorageSkillInvalidBundleError,
  type MoorageSkillNotice,
} from "@t3tools/contracts/moorageSkills";
import * as Effect from "effect/Effect";
import * as YAML from "yaml";

import { quoteColonPlainScalars } from "../../provider/Drivers/skillFrontmatter.ts";

const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const FRONTMATTER_BLOCK = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const MULTI_DOC_SEPARATOR = /^(?:---|\.\.\.)[ \t]*$/m;
const SCRIPT_EXTENSIONS = /\.(?:sh|bash|zsh|py|ts|mts|js|mjs|cjs|rb|pl)$/i;

const hasForbiddenYamlAst = (doc: YAML.Document.Parsed): boolean => {
  let forbidden = false;
  YAML.visit(doc, {
    Alias() {
      forbidden = true;
      return YAML.visit.BREAK;
    },
    Node(_key, node) {
      if (YAML.isNode(node)) {
        if (node.anchor !== undefined || node.tag !== undefined) {
          forbidden = true;
          return YAML.visit.BREAK;
        }
      }
      return undefined;
    },
  });
  return forbidden;
};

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
  readonly touchesAllowedTools: boolean;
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

export function normalizeAndValidatePath(rawPath: string): string | null {
  const normalized = rawPath.normalize("NFC");
  if (
    normalized.length === 0 ||
    normalized.includes("\\") ||
    normalized.includes("\0") ||
    normalized.includes(":") ||
    normalized.startsWith("/") ||
    normalized.endsWith("/")
  ) {
    return null;
  }
  const segments = normalized.split("/");
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === "." ||
      segment === ".." ||
      segment.endsWith(".") ||
      segment.endsWith(" ") ||
      /[\u0000-\u001f\u007f]/.test(segment) ||
      WINDOWS_RESERVED_NAME.test(segment)
    ) {
      return null;
    }
  }
  if (normalized === "SKILL.md") return normalized;
  if (
    (normalized.startsWith("references/") || normalized.startsWith("scripts/")) &&
    segments.length >= 2
  ) {
    return normalized;
  }
  return null;
}

const hasNonSimpleFxFrontmatter = (frontmatter: string): boolean => {
  for (const rawLine of frontmatter.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    if (/^\s+/.test(rawLine) || trimmed.startsWith("- ")) return true;
    const colon = rawLine.indexOf(":");
    if (colon <= 0) return true;
    const value = rawLine.slice(colon + 1).trim();
    if (value === "|" || value === ">" || value === "|-" || value === ">-") return true;
  }
  return false;
};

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
    const normalized = normalizeAndValidatePath(change.path);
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
      const firstIndex = existing.text.indexOf(change.replace.old);
      if (firstIndex === -1) {
        return yield* new MoorageSkillInvalidBundleError({
          path: normalized,
          reason: "replace-not-found",
        });
      }
      const secondIndex = existing.text.indexOf(
        change.replace.old,
        firstIndex + change.replace.old.length,
      );
      if (secondIndex !== -1) {
        return yield* new MoorageSkillInvalidBundleError({
          path: normalized,
          reason: "replace-ambiguous",
        });
      }
      const nextText =
        existing.text.slice(0, firstIndex) +
        change.replace.new +
        existing.text.slice(firstIndex + change.replace.old.length);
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

  return [...byPath.values()].sort((left, right) => compareAscii(left.path, right.path));
});

// Pure validation helper called inside SkillStore operation spans.
export const validateSkillBundle = Effect.fnUntraced(function* (input: {
  readonly skillName: string;
  readonly files: ReadonlyArray<MoorageSkillFile>;
  readonly descriptionOverride?: string | undefined;
}): Effect.fn.Return<ValidatedSkillBundle, MoorageSkillInvalidBundleError> {
  if (input.files.length > MOORAGE_SKILL_MAX_FILES) {
    return yield* new MoorageSkillInvalidBundleError({
      path: ".",
      reason: "too-many-files",
    });
  }

  const encoder = new TextEncoder();
  const seenLower = new Set<string>();
  const validated: Array<ValidatedSkillFile> = [];
  const notices: Array<MoorageSkillNotice> = [];
  let totalBytes = 0;
  let skillMd: ValidatedSkillFile | undefined;
  let hasScripts = false;

  for (const file of input.files) {
    const normalized = normalizeAndValidatePath(file.path);
    if (normalized === null) {
      return yield* new MoorageSkillInvalidBundleError({
        path: file.path,
        reason: "invalid-path",
      });
    }
    const folded = normalized.toLowerCase();
    if (seenLower.has(folded)) {
      return yield* new MoorageSkillInvalidBundleError({
        path: normalized,
        reason: "duplicate-path",
      });
    }
    seenLower.add(folded);

    if (file.executable && !normalized.startsWith("scripts/")) {
      return yield* new MoorageSkillInvalidBundleError({
        path: normalized,
        reason: "executable-outside-scripts",
      });
    }
    if (file.text.includes("\0")) {
      return yield* new MoorageSkillInvalidBundleError({
        path: normalized,
        reason: "binary-content",
      });
    }

    const bytes = encoder.encode(file.text);
    if (bytes.byteLength > MOORAGE_SKILL_MAX_FILE_BYTES) {
      return yield* new MoorageSkillInvalidBundleError({
        path: normalized,
        reason: "file-too-large",
      });
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > MOORAGE_SKILL_MAX_BUNDLE_BYTES) {
      return yield* new MoorageSkillInvalidBundleError({
        path: normalized,
        reason: "bundle-too-large",
      });
    }

    const entry: ValidatedSkillFile = {
      path: normalized,
      text: file.text,
      executable: file.executable,
      bytes,
      blobDigest: sha256Bytes(bytes),
    };
    validated.push(entry);
    if (normalized === "SKILL.md") {
      skillMd = entry;
    }
    if (normalized.startsWith("scripts/")) {
      hasScripts = true;
      if (!file.executable && SCRIPT_EXTENSIONS.test(normalized)) {
        notices.push({
          code: "script-not-executable",
          severity: "info",
          path: normalized,
          message:
            "Script is not marked executable (+x); agents must invoke it via an interpreter.",
        });
      }
    }
  }

  if (!skillMd) {
    return yield* new MoorageSkillInvalidBundleError({
      path: "SKILL.md",
      reason: "missing-skill-md",
    });
  }

  const match = FRONTMATTER_BLOCK.exec(skillMd.text);
  if (!match || match[1] === undefined) {
    return yield* new MoorageSkillInvalidBundleError({
      path: "SKILL.md",
      reason: "frontmatter-missing",
    });
  }
  const rawFrontmatter = match[1];
  if (MULTI_DOC_SEPARATOR.test(rawFrontmatter)) {
    return yield* new MoorageSkillInvalidBundleError({
      path: "SKILL.md",
      reason: "frontmatter-forbidden-yaml",
    });
  }

  let doc = YAML.parseDocument(rawFrontmatter);
  let usedColonQuoting = false;
  if (doc.errors.length > 0) {
    const quotedDoc = YAML.parseDocument(quoteColonPlainScalars(rawFrontmatter));
    if (quotedDoc.errors.length > 0) {
      return yield* new MoorageSkillInvalidBundleError({
        path: "SKILL.md",
        reason: "frontmatter-invalid",
      });
    }
    doc = quotedDoc;
    usedColonQuoting = true;
  }

  if (hasForbiddenYamlAst(doc)) {
    return yield* new MoorageSkillInvalidBundleError({
      path: "SKILL.md",
      reason: "frontmatter-forbidden-yaml",
    });
  }

  const parsed: unknown = doc.toJS();

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return yield* new MoorageSkillInvalidBundleError({
      path: "SKILL.md",
      reason: "frontmatter-invalid",
    });
  }

  const fields = parsed as Record<string, unknown>;
  if (fields.name !== input.skillName) {
    return yield* new MoorageSkillInvalidBundleError({
      path: "SKILL.md",
      reason: "frontmatter-name-mismatch",
    });
  }

  const rawDescription =
    typeof input.descriptionOverride === "string" && input.descriptionOverride.trim().length > 0
      ? input.descriptionOverride.trim()
      : typeof fields.description === "string"
        ? fields.description.trim()
        : "";
  if (rawDescription.length === 0 || rawDescription.length > MOORAGE_SKILL_DESCRIPTION_MAX_LENGTH) {
    return yield* new MoorageSkillInvalidBundleError({
      path: "SKILL.md",
      reason: "description-missing",
    });
  }

  if (usedColonQuoting) {
    notices.push({
      code: "frontmatter-colon-scalar",
      severity: "warning",
      path: "SKILL.md",
      message: "Quote plain frontmatter values containing ': ' for strict YAML parsers.",
    });
  }
  if (hasNonSimpleFxFrontmatter(rawFrontmatter)) {
    notices.push({
      code: "frontmatter-fx-header",
      severity: "info",
      path: "SKILL.md",
      message:
        "Multi-line or nested YAML frontmatter may be skipped by line-based parsers such as fx.",
    });
  }

  const touchesAllowedTools =
    Object.hasOwn(fields, "allowed-tools") || Object.hasOwn(fields, "allowedTools");
  if (touchesAllowedTools) {
    notices.push({
      code: "frontmatter-allowed-tools",
      severity: "info",
      path: "SKILL.md",
      message:
        "`allowed-tools` grants tool permissions in Claude Code and is ignored by other providers.",
    });
  }

  const lineCount = skillMd.text.split(/\r?\n/).length;
  if (lineCount > MOORAGE_SKILL_RECOMMENDED_MAX_LINES) {
    notices.push({
      code: "skill-md-long",
      severity: "warning",
      path: "SKILL.md",
      message: `SKILL.md has ${lineCount} lines; consider moving detailed checklists into references/.`,
    });
  }

  validated.sort((left, right) => compareAscii(left.path, right.path));
  return {
    files: validated,
    digest: computeBundleDigest(validated),
    description: rawDescription,
    totalBytes,
    hasScripts,
    touchesAllowedTools,
    notices,
  };
});
