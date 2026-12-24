import { boundedZip } from "@t3tools/client-runtime/zip/bounded-zip";
import type { MoorageSkillFile } from "@t3tools/contracts/moorageSkills";

/** A skill holds 1 MB; a zipped repository folder can have more beside it. */
const ZIP_MAX_BYTES = 20 * 1024 * 1024;
const EXECUTABLE_BITS = 0o111;

const loadJsZip = async () => (await import("jszip")).default;

export async function buildSkillZip(
  skillName: string,
  files: ReadonlyArray<MoorageSkillFile>,
): Promise<ArrayBuffer> {
  const zip = new (await loadJsZip())();
  for (const file of files)
    zip.file(`${skillName}/${file.path}`, file.text, {
      unixPermissions: file.executable ? 0o755 : 0o644,
    });
  return zip.generateAsync({ type: "arraybuffer", platform: "UNIX", compression: "DEFLATE" });
}

/** Saves `<name>-<label>.zip`; the label says which version it is, such as `v3` or `draft`. */
export async function downloadSkillZip(
  skillName: string,
  label: string,
  files: ReadonlyArray<MoorageSkillFile>,
): Promise<void> {
  const blob = new Blob([await buildSkillZip(skillName, files)], { type: "application/zip" });
  const url = URL.createObjectURL(blob);
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${skillName}-${label}.zip`;
  anchor.click();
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
