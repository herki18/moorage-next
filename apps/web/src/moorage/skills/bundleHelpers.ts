import { boundedZip } from "@t3tools/client-runtime/zip/bounded-zip";
import type { MoorageSkillFile } from "@t3tools/contracts/moorageSkills";
import { getMessages, msg } from "gt-react";

import { toastManager } from "~/components/ui/toast";
import { readSkillFileOnce } from "./data";

/** A skill holds 5 MB; a zipped repository folder can have more beside it. */
const ZIP_MAX_BYTES = 20 * 1024 * 1024;
const EXECUTABLE_BITS = 0o111;

const loadJsZip = async () => (await import("jszip")).default;

/** Null when the content of a file could not be read: a zip without it would look whole. */
export async function buildSkillZip(
  skillName: string,
  files: ReadonlyArray<MoorageSkillFile>,
): Promise<ArrayBuffer | null> {
  const zip = new (await loadJsZip())();
  const contents = await Promise.all(
    files.map(({ text, binary }) => (binary === undefined ? text : readSkillFileOnce(binary))),
  );
  for (const [index, { path, executable }] of files.entries()) {
    const content = contents[index];
    if (content === null || content === undefined) return null;
    zip.file(`${skillName}/${path}`, content, { unixPermissions: executable ? 0o755 : 0o644 });
  }
  return zip.generateAsync({ type: "arraybuffer", platform: "UNIX", compression: "DEFLATE" });
}

function saveAs(name: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
}

async function sayNotSaved(): Promise<void> {
  const m = await getMessages();
  toastManager.add({
    type: "error",
    title: m(msg("The download did not work")),
    description: m(msg("A file of the skill could not be read. Try again in a moment.")),
  });
}

export async function downloadSkillFile({ path, text, binary }: MoorageSkillFile): Promise<void> {
  const content = binary === undefined ? text : await readSkillFileOnce(binary);
  if (content === null) return sayNotSaved();
  saveAs(path.slice(path.lastIndexOf("/") + 1), new Blob([content as BlobPart]));
}

/** Saves `<name>-<label>.zip`; the label says which version it is, such as `v3` or `draft`. */
export async function downloadSkillZip(
  skillName: string,
  label: string,
  files: ReadonlyArray<MoorageSkillFile>,
): Promise<void> {
  const zip = await buildSkillZip(skillName, files);
  if (zip === null) return sayNotSaved();
  saveAs(`${skillName}-${label}.zip`, new Blob([zip], { type: "application/zip" }));
}

export interface SkillZipFile {
  /** As written in the zip, with any folder around it. */
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly executable: boolean;
}

/** The files in a zip; null when it is none, is damaged, has a password or is too large to open. */
export async function readSkillZip(file: Blob): Promise<ReadonlyArray<SkillZipFile> | null> {
  if (file.size > ZIP_MAX_BYTES) return null;
  try {
    const bytes = await file.arrayBuffer();
    const entries = await boundedZip(bytes, ZIP_MAX_BYTES, {
      maxFileBytes: ZIP_MAX_BYTES,
      totalLimit: ZIP_MAX_BYTES,
    });
    // The bounded reader leaves out file modes. By now the zip is known to be small.
    const directory = await (await loadJsZip()).loadAsync(bytes);
    return [...entries]
      .filter(([, entry]) => !entry.directory)
      .map(([path, entry]) => ({
        path,
        bytes: entry.bytes,
        executable: (Number(directory.files[path]?.unixPermissions ?? 0) & EXECUTABLE_BITS) !== 0,
      }));
  } catch {
    return null;
  }
}
