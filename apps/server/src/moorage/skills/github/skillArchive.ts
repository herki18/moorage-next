// oxlint-disable-next-line effecttsgo/node-builtin-import -- type-only, for the streams yauzl hands out.
import type * as NodeStream from "node:stream";
import {
  MOORAGE_SKILL_MAX_BUNDLE_BYTES,
  MOORAGE_SKILL_MAX_FILE_BYTES,
  MOORAGE_SKILL_MAX_FILES,
} from "@t3tools/contracts/moorageSkills";
import { normalizeSkillPath, normalizeSkillText } from "@t3tools/shared/moorageSkillBundle";
import * as Yauzl from "yauzl";

import { skillFileOf, type SkillFileWithContent } from "../bundleValidation.ts";

const MAX_ENTRIES = 50_000;
const MAX_SKILLS = 200;
const MAX_FOLDER_LENGTH = 512;
/** The longest folder and the longest file name in it. */
const MAX_PATH_LENGTH = 768;
const MAX_FOLDER_DEPTH = 12;
const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;
/** The text of every skill found is sent to the person who looks at the link. */
const MAX_TEXT_BYTES = 16 * 1024 * 1024;

const UNIX = 3;
const FILE_TYPE = 0o170000;
const REGULAR_FILE = 0o100000;
const ANY_EXECUTE_BIT = 0o111;
const LFS_POINTER = "version https://git-lfs.github.com/spec/";

export interface SkillFolder {
  /** In the repository; empty for the top. */
  readonly path: string;
  readonly files: ReadonlyArray<SkillFileWithContent>;
  readonly leftOut: ReadonlyArray<string>;
  /** Set when the skill is over a limit; `files` then holds only a part. */
  readonly tooLarge: "file-too-large" | "bundle-too-large" | "too-many-files" | null;
}

interface ArchiveFile {
  readonly entry: Yauzl.Entry;
  readonly path: string;
  readonly regular: boolean;
  readonly executable: boolean;
}

const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const isInside = (path: string, folder: string) => folder === "" || path.startsWith(`${folder}/`);

/** Git writes a mode only for files that are executable or symbolic links. */
function archiveFileOf(entry: Yauzl.Entry, name: string): ArchiveFile {
  const mode = entry.versionMadeBy >>> 8 === UNIX ? entry.externalFileAttributes >>> 16 : 0;
  const type = mode & FILE_TYPE;
  return {
    entry,
    path: name,
    regular: type === 0 || type === REGULAR_FILE,
    executable: (mode & ANY_EXECUTE_BIT) !== 0,
  };
}

async function readContent(stream: NodeStream.Readable) {
  const chunks: Array<Buffer> = [];
  let bytes = 0;
  // Leaving the loop early destroys the stream, so nothing past the limit is unpacked.
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    bytes += chunk.byteLength;
    if (bytes > MOORAGE_SKILL_MAX_FILE_BYTES) return { kind: "too-large", bytes } as const;
    chunks.push(chunk);
  }
  const data = new Uint8Array(Buffer.concat(chunks));
  // Git LFS keeps the file itself elsewhere.
  return data.byteLength < 1024 && Buffer.from(data).toString("latin1").startsWith(LFS_POINTER)
    ? ({ kind: "elsewhere", bytes } as const)
    : ({ kind: "file", data, bytes } as const);
}

/** A folder a skill can't hold is named once, not file by file. */
const leftOutName = (path: string) => {
  const top = path.split("/")[0]!;
  return path !== top && top.startsWith(".") ? `${top}/` : path;
};

/**
 * The skills in a repository archive from GitHub: every folder with a SKILL.md at or below
 * `folder`, or with `only` that folder alone. Null when the archive is over a limit. `found` is
 * false when the repository has no such folder.
 */
export async function readSkillArchive(
  archive: Uint8Array,
  within: { readonly folder: string; readonly only: boolean },
  signal: AbortSignal,
): Promise<{ readonly found: boolean; readonly skills: ReadonlyArray<SkillFolder> } | null> {
  const buffer = Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength);
  const zip = await Yauzl.fromBufferPromise(buffer, {
    lazyEntries: true,
    // Names are checked here instead: one odd name must not refuse the whole repository.
    decodeStrings: false,
    validateEntrySizes: true,
  });
  try {
    if (zip.entryCount > MAX_ENTRIES) return null;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const files: Array<ArchiveFile> = [];
    let found = within.folder === "";
    for await (const entry of zip.eachEntry()) {
      signal.throwIfAborted();
      let name: string;
      try {
        name = decoder.decode(entry.fileName as unknown as Buffer);
      } catch {
        continue;
      }
      // GitHub puts everything in one folder named after the commit.
      const path = name.slice(name.indexOf("/") + 1);
      if (path.length > MAX_PATH_LENGTH || !isInside(path, within.folder)) continue;
      found = true;
      if (path === "" || path.endsWith("/")) continue;
      if (path.split("/").some((segment) => segment === "" || segment === "." || segment === ".."))
        continue;
      files.push(archiveFileOf(entry, path));
    }

    const filesByFolder = new Map<string, Array<ArchiveFile>>();
    for (const { path, regular } of files) {
      const folder = folderOf(path);
      if (!regular || path.slice(path.lastIndexOf("/") + 1) !== "SKILL.md") continue;
      if (folder.length > MAX_FOLDER_LENGTH || folder.split("/").length > MAX_FOLDER_DEPTH)
        continue;
      filesByFolder.set(folder, []);
    }
    const wanted = [...filesByFolder.keys()].filter(
      (folder) => !within.only || folder === within.folder,
    );
    if (wanted.length > MAX_SKILLS) return null;
    // A file belongs to the nearest skill above it.
    const nearestSkill = (from: string): string | null => {
      let folder = from;
      while (folder !== "" && !filesByFolder.has(folder)) folder = folderOf(folder);
      return filesByFolder.has(folder) ? folder : null;
    };
    for (const file of files) {
      const folder = nearestSkill(folderOf(file.path));
      if (folder !== null) filesByFolder.get(folder)!.push(file);
    }

    const nestedIn = new Map<string, Array<string>>();
    for (const nested of filesByFolder.keys()) {
      if (nested === "") continue;
      const parent = nearestSkill(folderOf(nested));
      if (parent === null) continue;
      const name = parent === "" ? nested : nested.slice(parent.length + 1);
      nestedIn.set(parent, [...(nestedIn.get(parent) ?? []), `${name}/`]);
    }

    let unpacked = 0;
    let texts = 0;
    const skills: Array<SkillFolder> = [];
    for (const folder of wanted) {
      const own = filesByFolder.get(folder)!;
      const kept: Array<SkillFileWithContent> = [];
      const leftOut = new Set(nestedIn.get(folder));
      let tooLarge: SkillFolder["tooLarge"] = null;
      let bundleBytes = 0;
      // SKILL.md first, so its name and description are known even when the rest is too large.
      const ordered = own.toSorted(
        (left, right) =>
          Number(right.path.endsWith("SKILL.md")) - Number(left.path.endsWith("SKILL.md")),
      );
      for (const file of ordered) {
        const relative = folder === "" ? file.path : file.path.slice(folder.length + 1);
        const path = file.regular ? normalizeSkillPath(relative) : null;
        if (path === null) {
          leftOut.add(leftOutName(relative));
          continue;
        }
        if (tooLarge !== null) continue;
        signal.throwIfAborted();
        const content = await readContent(await zip.openReadStreamPromise(file.entry));
        unpacked += content.bytes;
        if (unpacked > MAX_UNPACKED_BYTES) return null;
        if (content.kind === "elsewhere") {
          leftOut.add(path);
          continue;
        }
        if (content.kind === "too-large") {
          tooLarge = "file-too-large";
          continue;
        }
        bundleBytes += content.bytes;
        if (bundleBytes > MOORAGE_SKILL_MAX_BUNDLE_BYTES) tooLarge = "bundle-too-large";
        else if (kept.length === MOORAGE_SKILL_MAX_FILES) tooLarge = "too-many-files";
        else {
          const kind = skillFileOf({ path, data: content.data, executable: file.executable });
          if (kind.binary === undefined) texts += content.bytes;
          if (texts > MAX_TEXT_BYTES) return null;
          kept.push({ ...kind, text: normalizeSkillText(path, kind.text) });
        }
      }
      skills.push({ path: folder, files: kept, leftOut: [...leftOut].toSorted(), tooLarge });
    }
    return { found, skills: skills.toSorted((left, right) => (left.path < right.path ? -1 : 1)) };
  } finally {
    zip.close();
  }
}
