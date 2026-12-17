import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const CONTROL_KEY_BYTES = 32;
const CONTROL_KEY_HEX_PATTERN = /^[0-9a-f]{64}$/;

export class ControlKeyError extends Schema.TaggedError<ControlKeyError>()("ControlKeyError", {
  controlKeyPath: Schema.String,
  operation: Schema.Literals(["read", "write"]),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    return this.operation === "read"
      ? `Failed to read build service control key at ${this.controlKeyPath}.`
      : `Failed to write build service control key at ${this.controlKeyPath}.`;
  }
}

const generateControlKey = (): string => {
  const bytes = new Uint8Array(CONTROL_KEY_BYTES);
  globalThis.crypto.getRandomValues(bytes);
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
};

export const constantTimeEqual = (provided: string, expected: string): boolean => {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
};

let tempSequence = 0;

// The control key only keeps agents' ordinary build commands from changing queue state;
// it is not a security boundary against arbitrary code running as the same OS user.
export const ensureControlKey = Effect.fn("ControlKey.ensure")(function* (controlKeyPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = path.dirname(controlKeyPath);

  const isSymlink = yield* fs.readLink(controlKeyPath).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

  if (!isSymlink) {
    const existing = yield* fs.readFileString(controlKeyPath).pipe(
      Effect.map((raw) => raw.trim()),
      Effect.catchIf(
        (cause) => cause.reason._tag === "NotFound",
        () => Effect.succeed(""),
      ),
      Effect.mapError(
        (cause) =>
          new ControlKeyError({
            controlKeyPath,
            operation: "read",
            cause,
          }),
      ),
    );
    if (CONTROL_KEY_HEX_PATTERN.test(existing)) {
      yield* fs.chmod(controlKeyPath, 0o600).pipe(
        Effect.mapError(
          (cause) =>
            new ControlKeyError({
              controlKeyPath,
              operation: "write",
              cause,
            }),
        ),
      );
      return existing;
    }
  }

  const key = generateControlKey();
  yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 }).pipe(
    Effect.andThen(
      Effect.suspend(() => {
        tempSequence += 1;
        const tmpPath = `${controlKeyPath}.tmp.${process.pid}.${tempSequence}`;
        return fs.writeFileString(tmpPath, `${key}\n`, { mode: 0o600 }).pipe(
          Effect.andThen(fs.rename(tmpPath, controlKeyPath)),
          Effect.tapError(() => fs.remove(tmpPath, { force: true }).pipe(Effect.ignore)),
        );
      }),
    ),
    Effect.mapError(
      (cause) =>
        new ControlKeyError({
          controlKeyPath,
          operation: "write",
          cause,
        }),
    ),
  );
  return key;
});

export const readControlKey = Effect.fn("ControlKey.read")(function* (controlKeyPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const raw = yield* fs.readFileString(controlKeyPath).pipe(
    Effect.mapError(
      (cause) =>
        new ControlKeyError({
          controlKeyPath,
          operation: "read",
          cause,
        }),
    ),
  );
  const key = raw.trim();
  if (!CONTROL_KEY_HEX_PATTERN.test(key)) {
    return yield* new ControlKeyError({
      controlKeyPath,
      operation: "read",
    });
  }
  return key;
});
