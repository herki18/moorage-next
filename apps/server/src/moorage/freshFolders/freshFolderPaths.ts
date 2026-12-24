import { codeFolderSetting } from "@t3tools/contracts/moorageCheckout";
import { FRESH_FOLDERS_DEFAULT_SUBFOLDER } from "@t3tools/contracts/moorageFreshFolders";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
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

/** The checkout a full copy was made from, as its marker records it; null for any other folder. */
export const fullCopySource = (path: Path.Path, folder: string) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fileSystem) => fileSystem.readFileString(fullCopyMarkerPath(path, folder))),
    Effect.map((written): string | null => written.trim() || null),
    Effect.orElseSucceed(() => null),
  );

/** A path as compared with others: symlinks resolved, and case folded where Windows ignores it. */
export const folderKey = Effect.fn("FreshFolderPaths.folderKey")(function* (
  path: Path.Path,
  folder: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const resolved = path.resolve(folder);
  const real = yield* fileSystem.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
  return (yield* HostProcess.isWindows) ? real.toLowerCase() : real;
});

/** Whether `folder` is a full copy made from `checkout`. */
export const isFullCopyOf = Effect.fn("FreshFolderPaths.isFullCopyOf")(function* (
  path: Path.Path,
  folder: string,
  checkout: string,
) {
  const source = yield* fullCopySource(path, folder);
  if (source === null) return false;
  return (yield* folderKey(path, source)) === (yield* folderKey(path, checkout));
});

/** Whether this computer or any of its projects makes fresh folders. */
export const freshFoldersInUse = (
  settings: Pick<ServerSettings, "freshFolderPerThread" | "projectSettingsOverrides">,
) =>
  settings.freshFolderPerThread ||
  Object.values(settings.projectSettingsOverrides).some(
    (overrides) => overrides?.freshFolderPerThread === true,
  );

/**
 * The folder fresh folders go in: the setting, else `threads` inside the code folder. Null when
 * the setting is not an absolute folder on this computer.
 */
export function freshFoldersRoot(
  settings: Pick<
    ServerSettings,
    "freshFoldersDirectory" | "addProjectBaseDirectory" | "ghqCloneLayout" | "agentFolder"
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

const FALLBACK_NAME_LENGTH = 48;
// Windows refuses these as file names, with or without an extension.
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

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
  if (name === "") {
    const tail = branch.split("/").at(-1) ?? branch;
    name = tail
      .replace(/[^A-Za-z0-9._-]/g, "-")
      .replace(/^[.-]+/, "")
      .slice(0, FALLBACK_NAME_LENGTH);
  }
  // Windows drops trailing dots and spaces, so two names could land in one folder.
  name = name.replace(/[. ]+$/, "");
  if (name === "") return "thread";
  return WINDOWS_RESERVED_NAME.test(name) ? `thread-${name}` : name;
}
