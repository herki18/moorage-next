import {
  codeFolderSetting,
  FRESH_FOLDERS_DEFAULT_SUBFOLDER,
  type ServerSettings,
} from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

/**
 * Written into a full copy's `.git` folder when it is made, so removal knows the folder is a
 * clone of its own that goes whole, not a worktree Git unregisters.
 */
const FULL_COPY_MARKER = "moorage-fresh-folder";

export const fullCopyMarkerPath = (path: Path.Path, folder: string) =>
  path.join(folder, ".git", FULL_COPY_MARKER);

/** Whether `folder` is a fresh folder made as a full copy. */
export const isFreshFolderCopy = (path: Path.Path, folder: string) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fileSystem) => fileSystem.exists(fullCopyMarkerPath(path, folder))),
    Effect.orElseSucceed(() => false),
  );

/**
 * The folder fresh folders go in: the setting, else `threads` inside the code folder. Null when
 * the setting is not an absolute folder on this computer.
 */
export function freshFoldersRoot(
  settings: Pick<
    ServerSettings,
    "freshFoldersDirectory" | "addProjectBaseDirectory" | "ghqCloneLayout"
  >,
  path: Path.Path,
  home: string,
): string | null {
  const written = settings.freshFoldersDirectory.trim();
  const folder =
    written === ""
      ? path.join(codeFolderSetting(settings).folder, FRESH_FOLDERS_DEFAULT_SUBFOLDER)
      : written;
  const expanded = expandHomePath(folder, home);
  if (!path.isAbsolute(expanded)) return null;
  const resolved = path.resolve(expanded);
  return path.dirname(resolved) === resolved ? null : resolved;
}

/** A folder name from the first words of the thread's first message, else from its branch. */
export function freshFolderName(message: string | undefined, branch: string): string {
  const words = (message ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/[\s-]+/)
    .filter((word) => word.length > 0)
    .slice(0, 6);
  let name = "";
  for (const word of words) {
    const next = name === "" ? word : `${name}-${word}`;
    if (next.length > 48) break;
    name = next;
  }
  if (name !== "") return name;
  const tail = branch.split("/").at(-1) ?? branch;
  return tail.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^[.-]+/, "") || "thread";
}
