import { type CodeFolderRefusal, codeFolderSetting } from "@t3tools/contracts/moorageCheckout";
import { ServerSettingsError } from "@t3tools/contracts/settings";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/**
 * Refuses a code folder that is missing or cannot be written to. The default folder is made when
 * it is missing, since a computer that was never set has nowhere else to clone.
 */
export const validateCodeFolder = Effect.fn("Moorage.validateCodeFolder")(function* (
  rawFolder: string,
  settingsPath: string,
  agentFolder: string,
): Effect.fn.Return<void, ServerSettingsError, FileSystem.FileSystem | Path.Path> {
  const trimmed = rawFolder.trim();
  if (trimmed.length === 0) return;

  const pathService = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const home = yield* HostProcess.HomeDirectory;
  const expanded = expandHomePath(trimmed, home);
  const refuse = (operation: CodeFolderRefusal, cause?: unknown) =>
    new ServerSettingsError({ settingsPath, operation, path: trimmed, cause });

  if (!pathService.isAbsolute(expanded)) return yield* refuse("code-folder-not-absolute");
  const unset = { addProjectBaseDirectory: "", ghqCloneLayout: false, agentFolder };
  const isDefault =
    pathService.resolve(expanded) ===
    pathService.resolve(expandHomePath(codeFolderSetting(unset).folder, home));

  const info = yield* fs.stat(expanded).pipe(
    Effect.catchIf(
      (cause) => cause.reason._tag === "NotFound" && isDefault,
      () => fs.makeDirectory(expanded, { recursive: true }).pipe(Effect.andThen(fs.stat(expanded))),
    ),
    Effect.mapError((cause) =>
      refuse(
        cause.reason._tag === "NotFound" ? "code-folder-missing" : "code-folder-not-writable",
        cause,
      ),
    ),
  );
  if (info.type !== "Directory") return yield* refuse("code-folder-not-folder");

  // An access check reads only the read-only attribute on Windows; making something is the test.
  yield* fs.makeTempDirectoryScoped({ directory: expanded, prefix: ".moorage-write-check-" }).pipe(
    Effect.scoped,
    Effect.mapError((cause) => refuse("code-folder-not-writable", cause)),
  );
});
