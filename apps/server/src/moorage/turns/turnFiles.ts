import { NonNegativeInt } from "@t3tools/contracts/baseSchemas";
import { TurnWhy } from "@t3tools/contracts/moorageTurns";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as Stream from "effect/Stream";

/** The files of the `turn` program (`native/turn/src/line.rs`), which run without a service of their own. */
const HISTORY_READ_BYTES = 64 * 1024;
const HISTORY_SHOWN = 50;

// `turn` leaves nothing out, but older and newer ones may.
const orNull = <Value extends Schema.Top & Schema.WithoutConstructorDefault>(value: Value) =>
  Schema.NullOr(value).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null)));

const LineEntry = Schema.Struct({
  id: Schema.String,
  pid: Schema.Int,
  kind: Schema.String,
  /** The main folder of the project. */
  project: Schema.String,
  thread: orNull(Schema.String),
  command: Schema.String,
  place: Schema.String,
  asked: NonNegativeInt,
  started: orNull(NonNegativeInt),
  idle: orNull(NonNegativeInt),
  asks: orNull(NonNegativeInt),
  group: orNull(Schema.String),
  inside: orNull(Schema.String),
  needs: orNull(NonNegativeInt),
  isSmall: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  why: orNull(Schema.Unknown),
});
export type LineEntry = Omit<typeof LineEntry.Type, "why"> & { readonly why: TurnWhy | null };

const HistoryEntry = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  project: Schema.String,
  thread: orNull(Schema.String),
  program: Schema.String,
  ended: NonNegativeInt,
  waited: NonNegativeInt,
  took: NonNegativeInt,
  asks: orNull(NonNegativeInt),
  peak: orNull(NonNegativeInt),
  processor: orNull(NonNegativeInt),
  outOfMemory: Schema.Boolean,
  code: Schema.Int,
  how: Schema.String,
});
export type HistoryEntry = typeof HistoryEntry.Type;

const Limits = {
  total: orNull(NonNegativeInt),
  kinds: Schema.Record(Schema.String, NonNegativeInt).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({})),
  ),
};
export const LimitsFile = Schema.Struct({
  ...Limits,
  version: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
  /** The most memory for all of them together. Only there when set, as its version says. */
  memory: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  /** The state folder of the server that keeps this file. Absent in one written by hand. */
  writtenBy: Schema.optionalKey(Schema.String),
  /** Made from the limits by whoever wrote them, so that an edit by hand shows. */
  seal: Schema.optionalKey(Schema.String),
  projects: Schema.Array(
    Schema.Struct({
      ...Limits,
      folders: Schema.Array(
        // `turn` names a folder without a slash at its end, and people often don't.
        Schema.String.pipe(
          Schema.decode({
            decode: SchemaGetter.transform((folder: string) => folder.replace(/(.)\/+$/, "$1")),
            encode: SchemaGetter.passthrough(),
          }),
        ),
      ).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
      off: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
    }),
  ).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
});
export type LimitsFile = typeof LimitsFile.Type;

const decodeLineEntry = Schema.decodeUnknownOption(Schema.fromJsonString(LineEntry));
const decodeWhy = Schema.decodeUnknownOption(TurnWhy);
const decodeHistoryEntry = Schema.decodeUnknownOption(Schema.fromJsonString(HistoryEntry));
const decodeLimitsFile = Schema.decodeUnknownOption(Schema.fromJsonString(LimitsFile));

const NO_LIMITS: LimitsFile = { version: 1, total: null, kinds: {}, projects: [] };

/** Everything in line, in order. Files of commands that end meanwhile are gone, which is no error. */
export const readLine = Effect.fnUntraced(function* (commands: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = yield* fileSystem.readDirectory(commands).pipe(Effect.orElseSucceed(() => []));
  const entries = yield* Effect.forEach(
    names.filter((name) => name.endsWith(".json")),
    (name) =>
      fileSystem.readFileString(path.join(commands, name)).pipe(
        Effect.map(decodeLineEntry),
        Effect.orElseSucceed(() => Option.none()),
      ),
    { concurrency: 8 },
  );
  return entries
    .flatMap((entry): ReadonlyArray<LineEntry> =>
      Option.isNone(entry)
        ? []
        : [{ ...entry.value, why: Option.getOrNull(decodeWhy(entry.value.why)) }],
    )
    .toSorted((left, right) => (left.place < right.place ? -1 : 1));
});

/** The newest first. Only the end of the file: it holds weeks. */
export const readHistory = Effect.fnUntraced(function* (file: string, size: number) {
  const fileSystem = yield* FileSystem.FileSystem;
  const offset = Math.max(0, size - HISTORY_READ_BYTES);
  const text = yield* fileSystem.stream(file, { offset }).pipe(
    Stream.decodeText,
    Stream.mkString,
    Effect.orElseSucceed(() => ""),
  );
  return text
    .split("\n")
    .flatMap((line) => Option.toArray(decodeHistoryEntry(line)))
    .slice(-HISTORY_SHOWN)
    .toReversed();
});

/** `limits` is what `turn` goes by: the usual ones where the file is missing or damaged. */
export const readLimits = Effect.fnUntraced(function* (file: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const text = yield* fileSystem.readFileString(file).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(null),
    ),
    Effect.orElseSucceed(() => ""),
  );
  const found = text === null ? Option.none<LimitsFile>() : decodeLimitsFile(text);
  return {
    text,
    isDamaged: text !== null && Option.isNone(found),
    limits: Option.getOrElse(found, () => NO_LIMITS),
  };
});
export type LimitsRead = Effect.Success<ReturnType<typeof readLimits>>;

/** The number of `turn` itself (`Settings::total`) for a computer where nobody set one. */
export const automaticTotal = (processors: number, memoryBytes: number) =>
  Math.max(1, Math.min(Math.floor(processors / 4), Math.floor(memoryBytes / 1024 ** 3 / 14)));

/**
 * The folder `turn` names a project by: worktrees and submodules belong to the main one. Read from
 * Git's own files, because this runs for every project and must not start a program for each.
 */
export const mainFolder = Effect.fnUntraced(function* (folder: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const read = (file: string) => fileSystem.readFileString(file).pipe(Effect.option);
  const here = yield* fileSystem.realPath(folder).pipe(Effect.orElseSucceed(() => folder));
  let isSubmodule = false;
  for (let at = here; at !== path.dirname(at); at = path.dirname(at)) {
    const git = path.join(at, ".git");
    if (!(yield* fileSystem.exists(git).pipe(Effect.orElseSucceed(() => false)))) continue;
    const link = Option.getOrElse(yield* read(git), () => "");
    const target = /^gitdir: (.+)$/m.exec(link)?.[1];
    // A folder, as in a main checkout.
    if (target === undefined) return { folder: at, isSubmodule };
    const own = path.resolve(at, target);
    const common = yield* read(path.join(own, "commondir"));
    // A submodule has none, and belongs to the repository around it.
    if (Option.isNone(common)) {
      isSubmodule = true;
      continue;
    }
    const shared = path.resolve(own, common.value.trim());
    const real = yield* fileSystem.realPath(shared).pipe(Effect.orElseSucceed(() => shared));
    return { folder: path.basename(real) === ".git" ? path.dirname(real) : real, isSubmodule };
  }
  return { folder: here, isSubmodule: false };
});
