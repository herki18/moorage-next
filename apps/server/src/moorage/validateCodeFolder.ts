import { ServerSettingsError } from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

export const validateCodeFolder = Effect.fn("Moorage.validateCodeFolder")(function* (
  rawFolder: string,
  settingsPath: string,
): Effect.fn.Return<void, ServerSettingsError, FileSystem.FileSystem | Path.Path> {
  const trimmed = rawFolder.trim();
  if (trimmed.length === 0) return;

  const pathService = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const home = yield* HostProcess.HomeDirectory;
  const expanded = expandHomePath(trimmed, home);

  if (!pathService.isAbsolute(expanded)) {
    return yield* new ServerSettingsError({
      settingsPath,
      operation: "validate-code-folder",
      detail: `Code folder must be an absolute path or start with ~/: ${trimmed}`,
    });
  }

  const info = yield* fs.stat(expanded).pipe(
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath,
          operation: "validate-code-folder",
          detail:
            cause.reason._tag === "NotFound"
              ? `Folder does not exist: ${trimmed}`
              : cause.reason._tag === "PermissionDenied"
                ? `Cannot access folder: ${trimmed}`
                : `Cannot access folder: ${trimmed}`,
          cause,
        }),
    ),
  );

  if (info.type !== "Directory") {
    return yield* new ServerSettingsError({
      settingsPath,
      operation: "validate-code-folder",
      detail: `Path is not a folder: ${trimmed}`,
    });
  }

  yield* fs.access(expanded, { writable: true }).pipe(
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath,
          operation: "validate-code-folder",
          detail: `Folder is not writable: ${trimmed}`,
          cause,
        }),
    ),
  );
});
