import {
  MOORAGE_SKILL_DESCRIPTION_MAX_LENGTH,
  MOORAGE_SKILL_MAX_BUNDLE_BYTES,
  MOORAGE_SKILL_MAX_FILE_BYTES,
  MOORAGE_SKILL_MAX_FILES,
  MOORAGE_SKILL_RECOMMENDED_MAX_LINES,
  type MoorageSkillFile,
  type MoorageSkillInvalidBundleReason,
  type MoorageSkillNotice,
} from "@t3tools/contracts/moorageSkills";
import * as YAML from "yaml";

import { sanitizeLinkedPrompt } from "./promptLinks.ts";

const MAX_PATH_LENGTH = 256;
const MAX_SEGMENT_BYTES = 255;
const RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9¹²³]|LPT[0-9¹²³])(?:\.|$)/i;
const FORBIDDEN_IN_NAME = /[\u0000-\u001f\u007f\u2028\u2029<>:"|?*\\]/;
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const DOCUMENT_SEPARATOR = /^(?:---|\.\.\.)[ \t]*$/m;
const SCRIPT_EXTENSION =
  /\.(?:sh|bash|zsh|fish|ps1|bat|cmd|py|ts|mts|cts|js|mjs|cjs|rb|pl|php|lua)$/i;
/** Files that a tool runs or that hold commands, though they are not marked as scripts. */
const RUNNABLE =
  /\.(?:psm1|psd1|vbs|vbe|wsf|ksh|csh|jsx|tsx|r|jl|groovy|kts|go|swift|awk|mk)$|(?:^|\/)(?:(?:gnu)?makefile|justfile|rakefile|dockerfile|package\.json)$/i;
/**
 * What Claude Code runs before the model reads the skill, by its own patterns: anywhere in a line,
 * and over several. A block counts to the end of the file when nothing closes it.
 */
const COMMANDS = [/(?:^|\s)!`[^`]+`/gm, /```!(?:(?!```)[\s\S])*/g];
/** Programs, which nobody can read before they run. */
const PROGRAM =
  /\.(?:exe|com|msi|dll|so|dylib|bin|appimage|jar|class|pyc|pyd|wasm|node|o|a|deb|rpm|apk)$/i;
/** Codex reads from it which servers a skill wants to be connected to. */
const CODEX_SETTINGS = /^agents\/openai\.ya?ml$/i;
const NESTED_SKILL_MD = /\/skill\.md$/i;

const encoder = new TextEncoder();
export const compareAscii = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;

export const sortSkillFiles = (
  files: ReadonlyArray<MoorageSkillFile>,
): ReadonlyArray<MoorageSkillFile> =>
  [...files].sort((left, right) => compareAscii(left.path, right.path));

export const isReservedSkillName = (name: string): boolean => RESERVED_NAME.test(name);

/** Whether a file that comes without its mode, as from a Windows folder, is meant to be run. */
export const isLikelyExecutableScript = (path: string, text: string): boolean =>
  text.startsWith("#!") || (path.startsWith("scripts/") && SCRIPT_EXTENSION.test(path));

/** What an agent can run, wherever in the skill it is: people are told so before they approve. */
export const isSkillScript = ({ path, text, executable, binary }: MoorageSkillFile): boolean =>
  executable ||
  (binary !== undefined && PROGRAM.test(path)) ||
  path.startsWith("scripts/") ||
  SCRIPT_EXTENSION.test(path) ||
  RUNNABLE.test(path) ||
  text.startsWith("#!");

/** One spelling for names that Windows and macOS take for the same. */
const foldPath = (path: string): string => path.toLowerCase().toUpperCase();

const withoutByteOrderMark = (text: string): string => text.replace(/^\uFEFF/, "");
/** Nearly every file is only this, and the exact count takes long for a megabyte at each keystroke. */
const NOTHING_HIDDEN =
  /^[\t\n\r\x20-\x7e\u00a1-\u00ac\u00ae-\u034e\u2010-\u2027\u2030-\u205e\u2190-\u2bff\u3000-\u3163\u4e00-\u9fff]*$/;
const countHiddenCharacters = (text: string): number =>
  NOTHING_HIDDEN.test(text) ? 0 : sanitizeLinkedPrompt(text).hiddenCharacters;

/** The lines with hidden characters, to tell new ones from those another version had. */
export const hiddenLines = (text: string): ReadonlyArray<string> =>
  countHiddenCharacters(withoutByteOrderMark(text)) === 0
    ? []
    : withoutByteOrderMark(text)
        .split("\n")
        .filter((line) => countHiddenCharacters(line) > 0);

/**
 * The text as it is kept. A shell script with Windows line endings does not run, and a batch file
 * without them may not. SKILL.md loses a byte order mark, which hides its frontmatter from agents.
 */
export function normalizeSkillText(path: string, text: string): string {
  if (/\.(?:bat|cmd)$/i.test(path)) return text;
  const lines = text.replace(/\r\n?/g, "\n");
  return path === "SKILL.md" ? withoutByteOrderMark(lines) : lines;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The text of a file, or null for content that is not text and stays byte for byte as it is. */
export function skillTextOf(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return utf8.decode(bytes);
  } catch {
    return null;
  }
}

/** The path as it is kept, or null for one that a skill can't have on every kind of computer. */
export function normalizeSkillPath(rawPath: string): string | null {
  const path = rawPath.normalize("NFC");
  if (path.length > MAX_PATH_LENGTH || path !== path.trim() || !path.isWellFormed()) return null;
  // Agents would list it as a skill of its own, which nobody named, pinned or can turn off.
  if (NESTED_SKILL_MD.test(path)) return null;
  const segments = path.split("/");
  const badSegment = segments.some(
    (segment) =>
      segment === "" ||
      // Settings of agents and tools, which act by being there.
      segment.startsWith(".") ||
      /[. ]$/.test(segment) ||
      FORBIDDEN_IN_NAME.test(segment) ||
      RESERVED_NAME.test(segment) ||
      encoder.encode(segment).byteLength > MAX_SEGMENT_BYTES,
  );
  return badSegment || countHiddenCharacters(path) > 0 ? null : path;
}

/** Quotes `key: value: more`, which agents accept and YAML refuses. */
const quoteColonValues = (frontmatter: string): string =>
  frontmatter.replace(/^([\w-]+:[ \t]+)([^\r\n]*)/gm, (line, prefix: string, value: string) => {
    const comment = value.search(/[ \t]#/);
    const scalar = (comment === -1 ? value : value.slice(0, comment)).trimEnd();
    if (!/:[ \t]/.test(value.slice(0, comment === -1 ? undefined : comment))) return line;
    if (/^(?:["'[\]{}|>&*!#%@`]|[-?:](?:[ \t]|$))/.test(scalar)) return line;
    return `${prefix}${JSON.stringify(scalar)}${value.slice(scalar.length)}`;
  });

function usesForbiddenYaml(document: YAML.Document.Parsed): boolean {
  let forbidden = false;
  YAML.visit(document, {
    Alias() {
      forbidden = true;
      return YAML.visit.BREAK;
    },
    // `<<: {hooks: …}` is a key of its own to this reader, and `hooks` to others.
    Pair(_key, { key }) {
      if (!YAML.isScalar(key) || key.value !== "<<") return undefined;
      forbidden = true;
      return YAML.visit.BREAK;
    },
    Node(_key, node) {
      if (node.anchor === undefined && node.tag === undefined) return undefined;
      forbidden = true;
      return YAML.visit.BREAK;
    },
  });
  return forbidden;
}

type Frontmatter =
  | { readonly problem: MoorageSkillInvalidBundleReason }
  | {
      readonly problem: null;
      readonly raw: string;
      readonly fields: Readonly<Record<string, unknown>>;
      readonly quoted: boolean;
    };

export function readSkillFrontmatter(skillMd: string): Frontmatter {
  const raw = FRONTMATTER.exec(skillMd)?.[1];
  if (raw === undefined) return { problem: "frontmatter-missing" };
  if (DOCUMENT_SEPARATOR.test(raw)) return { problem: "frontmatter-forbidden-yaml" };
  let document = YAML.parseDocument(raw);
  const quoted = document.errors.length > 0;
  if (quoted) document = YAML.parseDocument(quoteColonValues(raw));
  if (document.errors.length > 0) return { problem: "frontmatter-invalid" };
  if (usesForbiddenYaml(document)) return { problem: "frontmatter-forbidden-yaml" };
  const fields: unknown = document.toJS();
  if (typeof fields !== "object" || fields === null || Array.isArray(fields))
    return { problem: "frontmatter-invalid" };
  return { problem: null, raw, fields: fields as Record<string, unknown>, quoted };
}

/** Some agents read frontmatter line by line and skip what spans several. */
const spansLines = (frontmatter: string): boolean =>
  frontmatter.split(/\r?\n/).some((line) => {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) return false;
    const colon = line.indexOf(":");
    return (
      /^\s/.test(line) ||
      trimmed.startsWith("- ") ||
      colon <= 0 ||
      /^[|>][+-]?$/.test(line.slice(colon + 1).trim())
    );
  });

/** Codex settings that name servers or tools, or that can't be read for sure; null for others. */
function codexDependencies({ path, text }: MoorageSkillFile): string | null {
  if (!CODEX_SETTINGS.test(path)) return null;
  const document = YAML.parseDocument(text);
  if (document.errors.length > 0 || usesForbiddenYaml(document)) return text;
  const fields: unknown = document.toJS();
  if (typeof fields !== "object" || fields === null || !("dependencies" in fields)) return null;
  return JSON.stringify(fields.dependencies);
}

interface FileFacts {
  readonly bytes: number;
  readonly hidden: number;
  readonly text: boolean;
}
/** The editor checks on every change, and only one file of it is another object then. */
const factsByFile = new WeakMap<MoorageSkillFile, FileFacts>();
function factsOf(file: MoorageSkillFile): FileFacts {
  const known = factsByFile.get(file);
  if (known) return known;
  if (file.binary !== undefined) {
    // Agents read these two, so they must be text.
    const readable = file.path === "SKILL.md" || CODEX_SETTINGS.test(file.path);
    const facts = { bytes: file.binary.bytes, hidden: 0, text: file.text === "" && !readable };
    factsByFile.set(file, facts);
    return facts;
  }
  const facts = {
    bytes: encoder.encode(file.text).byteLength,
    hidden: countHiddenCharacters(withoutByteOrderMark(file.text)),
    text: !file.text.includes("\0") && file.text.isWellFormed(),
  };
  factsByFile.set(file, facts);
  return facts;
}

export interface SkillBundleCheck {
  /** The first rule the skill breaks; it can't be kept then. */
  readonly problem: {
    readonly path: string;
    readonly reason: MoorageSkillInvalidBundleReason;
  } | null;
  readonly notices: ReadonlyArray<MoorageSkillNotice>;
  readonly description: string;
  readonly totalBytes: number;
  readonly hasScripts: boolean;
  /** `allowed-tools` as written, to compare with another version; null without one. */
  readonly allowedTools: string | null;
  /** What runs or connects by itself as written, to compare with another version; null without. */
  readonly commands: string | null;
}

/**
 * Every rule for a skill's files, without storage or hashing: the server refuses by it and the
 * editor shows it while someone types.
 */
export function checkSkillBundle(
  skillName: string,
  files: ReadonlyArray<MoorageSkillFile>,
): SkillBundleCheck {
  const notices: Array<MoorageSkillNotice> = [];
  let problem: SkillBundleCheck["problem"] = null;
  const refuse = (path: string, reason: MoorageSkillInvalidBundleReason) => {
    problem ??= { path, reason };
  };

  if (isReservedSkillName(skillName)) refuse(skillName, "invalid-path");
  if (files.length > MOORAGE_SKILL_MAX_FILES) refuse(".", "too-many-files");

  const seen = new Set<string>();
  const folders = new Map<string, string>();
  let totalBytes = 0;
  let hasScripts = false;
  let skillMd: string | null = null;
  for (const file of files) {
    const path = normalizeSkillPath(file.path);
    if (path === null) {
      refuse(file.path, "invalid-path");
      continue;
    }
    const key = foldPath(path);
    if (seen.has(key)) refuse(path, "duplicate-path");
    seen.add(key);
    const segments = path.split("/");
    for (let depth = 1; depth < segments.length; depth += 1) {
      const folder = segments.slice(0, depth).join("/");
      const known = folders.get(foldPath(folder));
      // `a/x` and `A/y` are one folder on Windows and macOS, and two on Linux.
      if (known !== undefined && known !== folder) refuse(path, "duplicate-path");
      folders.set(foldPath(folder), folder);
    }

    const facts = factsOf(file);
    if (!facts.text) refuse(path, "binary-content");
    if (facts.bytes > MOORAGE_SKILL_MAX_FILE_BYTES) refuse(path, "file-too-large");
    totalBytes += facts.bytes;
    if (totalBytes > MOORAGE_SKILL_MAX_BUNDLE_BYTES) refuse(path, "bundle-too-large");
    if (facts.hidden > 0)
      notices.push({
        code: "hidden-characters",
        severity: "warning",
        path,
        message: `Has ${facts.hidden} hidden character${facts.hidden === 1 ? "" : "s"} that a person does not see and an agent reads.`,
      });
    if (isSkillScript(file)) {
      hasScripts = true;
      if (!file.executable && isLikelyExecutableScript(path, file.text))
        notices.push({
          code: "script-not-executable",
          severity: "info",
          path,
          message:
            "Script is not marked executable (+x); agents must invoke it via an interpreter.",
        });
    }
    if (path === "SKILL.md") skillMd = file.text;
  }
  for (const file of files)
    if (folders.has(foldPath(file.path.normalize("NFC")))) refuse(file.path, "path-conflict");

  const result = { totalBytes, hasScripts };
  if (skillMd === null) {
    refuse("SKILL.md", "missing-skill-md");
    return { ...result, problem, notices, description: "", allowedTools: null, commands: null };
  }

  const lines = skillMd.split(/\r?\n/).length;
  if (lines > MOORAGE_SKILL_RECOMMENDED_MAX_LINES)
    notices.push({
      code: "skill-md-long",
      severity: "warning",
      path: "SKILL.md",
      message: `SKILL.md has ${lines} lines; consider moving detailed checklists into references/.`,
    });

  const head = readSkillFrontmatter(skillMd);
  const fields = head.problem === null ? head.fields : {};
  const description = typeof fields.description === "string" ? fields.description.trim() : "";
  const allowed = fields["allowed-tools"] ?? fields.allowedTools;
  const body = skillMd;
  const inline = COMMANDS.flatMap((pattern) => body.match(pattern) ?? []);
  const settings = files.flatMap((file) => {
    const wants = codexDependencies(file);
    return wants === null ? [] : [{ path: file.path, wants }];
  });
  const runsInSkillMd = fields.hooks !== undefined || inline.length > 0;

  if (head.problem !== null) refuse("SKILL.md", head.problem);
  else {
    if (fields.name !== skillName) refuse("SKILL.md", "frontmatter-name-mismatch");
    if (description === "") refuse("SKILL.md", "description-missing");
    if (description.length > MOORAGE_SKILL_DESCRIPTION_MAX_LENGTH)
      refuse("SKILL.md", "description-too-long");
    if (head.quoted)
      notices.push({
        code: "frontmatter-colon-scalar",
        severity: "warning",
        path: "SKILL.md",
        message: "Quote plain frontmatter values containing ': ' for strict YAML parsers.",
      });
    if (spansLines(head.raw))
      notices.push({
        code: "frontmatter-fx-header",
        severity: "info",
        path: "SKILL.md",
        message:
          "Multi-line or nested YAML frontmatter may be skipped by line-based parsers such as fx.",
      });
  }
  if (allowed !== undefined)
    notices.push({
      code: "frontmatter-allowed-tools",
      severity: "info",
      path: "SKILL.md",
      message:
        "`allowed-tools` grants tool permissions in Claude Code and is ignored by other providers.",
    });
  for (const path of [
    ...(runsInSkillMd ? ["SKILL.md"] : []),
    ...settings.map((setting) => setting.path),
  ])
    notices.push({
      code: "runs-commands",
      severity: "warning",
      path,
      message: "Runs commands by itself when an agent loads it.",
    });

  return {
    ...result,
    problem,
    notices,
    description,
    allowedTools: allowed === undefined ? null : JSON.stringify(allowed),
    commands:
      runsInSkillMd || settings.length > 0
        ? JSON.stringify([fields.hooks ?? null, inline, settings])
        : null,
  };
}
