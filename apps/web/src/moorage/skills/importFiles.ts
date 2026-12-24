import {
  MOORAGE_SKILL_MAX_BUNDLE_BYTES,
  MOORAGE_SKILL_MAX_FILE_BYTES,
  MOORAGE_SKILL_MAX_FILES,
  type MoorageSkillFile,
} from "@t3tools/contracts/moorageSkills";
import { isLikelyExecutableScript, normalizeSkillPath } from "@t3tools/shared/moorageSkillBundle";

import { readSkillZip } from "./bundleHelpers";
import { skillContentOf } from "./skillContent";

/** Something chosen for import, before it is known whether a skill can hold it. */
export interface ImportEntry {
  readonly path: string;
  /** Null for what can't be read, such as a folder without access or a link that leads nowhere. */
  readonly file: {
    readonly size: number;
    readonly executable: boolean;
    readonly read: () => Promise<Uint8Array>;
  } | null;
}

export type LeftOutReason = "outside" | "name" | "second" | "too-large" | "unreadable" | "twice";

export interface LeftOutFile {
  readonly path: string;
  readonly reason: LeftOutReason;
  /** A file that comes along names it, so the skill may not work without it. */
  readonly named: boolean;
}

export type SkillImport =
  | { readonly problem: "no-skill" | "several-skills" }
  | {
      readonly problem: null;
      /** The name of the skill's folder, empty when it is not known. */
      readonly folder: string;
      readonly files: ReadonlyArray<MoorageSkillFile>;
      readonly leftOut: ReadonlyArray<LeftOutFile>;
    };

/** What a computer or Git adds by itself. Nobody misses it, so it is not named as left out. */
const NOT_OF_THE_SKILL =
  /(?:^|\/)(?:\.git|node_modules|__MACOSX|\.DS_Store|Thumbs\.db|desktop\.ini)(?:\/|$)/;
const SKILL_MD = "SKILL.md";

/** What stands beside the skill's folder, named once however much is in it. */
function besideFolder(path: string, folder: string): string {
  const [of, segments] = [folder.split("/"), path.split("/")];
  const apart = segments.findIndex((segment, index) => segment !== of[index]);
  const name = segments.slice(0, apart + 1).join("/");
  return apart === segments.length - 1 ? name : `${name}/`;
}

/** The one skill among the entries, wherever in them its folder is, and what of it can't come along. */
export async function readSkillImport(entries: ReadonlyArray<ImportEntry>): Promise<SkillImport> {
  const own = entries.flatMap((entry) => {
    const path = entry.path.replaceAll("\\", "/").replace(/^(?:\.?\/)+/, "");
    return path === "" || NOT_OF_THE_SKILL.test(path) ? [] : [{ ...entry, path }];
  });
  const folders = own.flatMap(({ path }) =>
    path === SKILL_MD || path.endsWith(`/${SKILL_MD}`) ? [path.slice(0, -SKILL_MD.length)] : [],
  );
  const depth = (folder: string) => folder.split("/").length;
  const top = Math.min(...folders.map(depth));
  const [folder, another] = folders.filter((candidate) => depth(candidate) === top);
  if (folder === undefined) return { problem: "no-skill" };
  if (another !== undefined) return { problem: "several-skills" };

  const files: Array<MoorageSkillFile> = [];
  const leftOut: Array<Omit<LeftOutFile, "named">> = [];
  const seen = new Set<string>();
  const beside = new Set<string>();
  let totalBytes = 0;
  // SKILL.md first, so its name and description are there however much of the rest is read.
  const inOrder = own.toSorted(
    (left, right) =>
      Number(right.path === folder + SKILL_MD) - Number(left.path === folder + SKILL_MD),
  );
  for (const { path: written, file } of inOrder) {
    // The skill can't be kept then, and says so; the rest of a huge folder is not read for that.
    if (files.length > MOORAGE_SKILL_MAX_FILES || totalBytes > MOORAGE_SKILL_MAX_BUNDLE_BYTES)
      break;
    if (!written.startsWith(folder)) {
      beside.add(besideFolder(written, folder));
      continue;
    }
    const path = written.slice(folder.length);
    const kept = normalizeSkillPath(path);
    const leave = (reason: LeftOutReason) => void leftOut.push({ path, reason });
    if (file === null) leave("unreadable");
    else if (kept === null) leave(/\/SKILL\.md$/i.test(path) ? "second" : "name");
    else if (seen.has(kept.toLowerCase())) leave("twice");
    else if (file.size > MOORAGE_SKILL_MAX_FILE_BYTES) leave("too-large");
    else {
      const bytes = await file.read().catch(() => null);
      if (bytes === null) leave("unreadable");
      else {
        const content = skillContentOf(kept, bytes);
        seen.add(kept.toLowerCase());
        totalBytes += bytes.byteLength;
        files.push({
          path: kept,
          ...content,
          executable:
            file.executable ||
            (content.binary === undefined && isLikelyExecutableScript(kept, content.text)),
        });
      }
    }
  }
  for (const path of beside) leftOut.push({ path, reason: "outside" });
  files.sort(
    (left, right) =>
      Number(right.path === SKILL_MD) - Number(left.path === SKILL_MD) ||
      (left.path < right.path ? -1 : 1),
  );
  return {
    problem: null,
    folder: folder.split("/").at(-2) ?? "",
    files,
    leftOut: leftOut.map((entry) => ({
      ...entry,
      named: files.some(({ text }) => text.includes(entry.path)),
    })),
  };
}

const entryOf = (path: string, file: File): ImportEntry => ({
  path,
  file: {
    size: file.size,
    executable: false,
    read: async () => new Uint8Array(await file.arrayBuffer()),
  },
});

export const entriesOfPicker = (files: Iterable<File>): ReadonlyArray<ImportEntry> =>
  Array.from(files, (file) => entryOf(file.webkitRelativePath || file.name, file));

/** Null for a zip that can't be opened. */
export async function entriesOfZip(zip: File): Promise<ReadonlyArray<ImportEntry> | null> {
  const files = await readSkillZip(zip);
  return (
    files?.map(({ path, bytes, executable }) => ({
      path,
      file: { size: bytes.byteLength, executable, read: async () => bytes },
    })) ?? null
  );
}

/** What a folder holds; null when it can't be read to its end. */
function readFolder(folder: FileSystemDirectoryEntry): Promise<Array<FileSystemEntry> | null> {
  const reader = folder.createReader();
  const all: Array<FileSystemEntry> = [];
  return new Promise((resolve) => {
    const next = () =>
      reader.readEntries(
        (batch) => {
          if (batch.length === 0) return resolve(all);
          all.push(...batch);
          next();
        },
        () => resolve(null),
      );
    next();
  });
}

async function walk(entry: FileSystemEntry, into: string): Promise<ReadonlyArray<ImportEntry>> {
  const path = into === "" ? entry.name : `${into}/${entry.name}`;
  if (NOT_OF_THE_SKILL.test(path)) return [];
  if (entry.isDirectory) {
    const inside = await readFolder(entry as FileSystemDirectoryEntry);
    if (inside === null) return [{ path: `${path}/`, file: null }];
    const found: Array<ImportEntry> = [];
    for (const child of inside) found.push(...(await walk(child, path)));
    return found;
  }
  const file = await new Promise<File | null>((resolve) =>
    (entry as FileSystemFileEntry).file(resolve, () => resolve(null)),
  );
  return [file === null ? { path, file } : entryOf(path, file)];
}

export async function entriesOfDrop(
  data: DataTransfer,
): Promise<ReadonlyArray<ImportEntry> | null> {
  const files = [...data.files];
  // Read before the first wait: the browser empties a drop as soon as its event ends.
  const entries = [...data.items].flatMap((item) => item.webkitGetAsEntry?.() ?? []);
  const [only] = files;
  if (files.length === 1 && only !== undefined && /\.(?:zip|skill)$/i.test(only.name))
    return entriesOfZip(only);
  if (entries.length === 0) return entriesOfPicker(files);
  const found: Array<ImportEntry> = [];
  for (const entry of entries) found.push(...(await walk(entry, "")));
  return found;
}
