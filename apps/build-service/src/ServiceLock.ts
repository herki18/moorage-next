// oxlint-disable effecttsgo/node-builtin-import -- The single-instance lock uses a native SQLite exclusive transaction held for the service lifetime.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

export class BuildServiceAlreadyRunningError extends Schema.TaggedError<BuildServiceAlreadyRunningError>()(
  "BuildServiceAlreadyRunningError",
  {
    lockPath: Schema.String,
  },
) {
  override get message(): string {
    return `Another build service already owns ${this.lockPath}.`;
  }
}

export class UnsafeRuntimeDirectoryError extends Schema.TaggedError<UnsafeRuntimeDirectoryError>()(
  "UnsafeRuntimeDirectoryError",
  {
    directory: Schema.String,
    reason: Schema.Literals(["symlink", "not-directory", "wrong-owner"]),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "symlink":
        return `Refusing to use symlinked runtime directory ${this.directory}.`;
      case "not-directory":
        return `Runtime path ${this.directory} is not a directory.`;
      case "wrong-owner":
        return `Refusing to use shared runtime directory ${this.directory} not owned by the current user.`;
    }
  }
}

export class ServiceLockError extends Schema.TaggedError<ServiceLockError>()("ServiceLockError", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to prepare service lock at ${this.path}.`;
  }
}

const isSqliteBusy = (cause: unknown): boolean =>
  cause instanceof Error &&
  (("errcode" in cause && cause.errcode === 5) ||
    ("code" in cause && cause.code === "SQLITE_BUSY"));

export const ensurePrivateDirectory = Effect.fn("ServiceLock.ensurePrivateDirectory")(function* (
  directory: string,
) {
  return yield* Effect.try({
    try: () => {
      NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const info = NodeFS.lstatSync(directory);
      if (info.isSymbolicLink()) {
        return { ok: false as const, reason: "symlink" as const };
      }
      if (!info.isDirectory()) {
        return { ok: false as const, reason: "not-directory" as const };
      }
      const uid = process.getuid?.();
      if (uid !== undefined && info.uid !== uid) {
        return { ok: false as const, reason: "wrong-owner" as const };
      }
      NodeFS.chmodSync(directory, 0o700);
      return { ok: true as const };
    },
    catch: (cause) =>
      new ServiceLockError({
        path: directory,
        cause,
      }),
  }).pipe(
    Effect.flatMap((result) =>
      result.ok
        ? Effect.void
        : Effect.fail(
            new UnsafeRuntimeDirectoryError({
              directory,
              reason: result.reason,
            }),
          ),
    ),
  );
});

/**
 * Holds an OS-backed exclusive SQLite transaction on `lockPath` for the lifetime of the scope.
 * Never unlink `lockPath`: the kernel releases the lock automatically even after SIGKILL.
 */
export const acquireServiceLock = Effect.fn("ServiceLock.acquire")(function* (input: {
  readonly stateDir: string;
  readonly socketDir: string;
  readonly lockPath: string;
}): Effect.fn.Return<
  void,
  BuildServiceAlreadyRunningError | UnsafeRuntimeDirectoryError | ServiceLockError,
  Scope.Scope
> {
  yield* ensurePrivateDirectory(input.stateDir);
  if (input.socketDir !== input.stateDir) {
    yield* ensurePrivateDirectory(input.socketDir);
  }

  yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        if (!NodeFS.existsSync(input.lockPath)) {
          NodeFS.closeSync(NodeFS.openSync(input.lockPath, "a", 0o600));
        }
        NodeFS.chmodSync(input.lockPath, 0o600);
        const db = new NodeSqlite.DatabaseSync(input.lockPath);
        try {
          db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
          return db;
        } catch (error) {
          db.close();
          throw error;
        }
      },
      catch: (cause) =>
        isSqliteBusy(cause)
          ? new BuildServiceAlreadyRunningError({ lockPath: input.lockPath })
          : new ServiceLockError({ path: input.lockPath, cause }),
    }),
    (db) =>
      Effect.sync(() => {
        try {
          db.exec("ROLLBACK;");
        } catch {
          // Transaction may already be closed.
        }
        try {
          db.close();
        } catch {
          // Ignore close errors during shutdown.
        }
      }),
  );
});
