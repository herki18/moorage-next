// oxlint-disable-next-line effecttsgo/node-builtin-import -- the names of folders as Windows has them.
import * as NodeFSP from "node:fs/promises";

import { NonNegativeInt } from "@t3tools/contracts/baseSchemas";
import { TurnWhy } from "@t3tools/contracts/moorageTurns";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as Stream from "effect/Stream";

/** The files of the `turn` program (`native/turn/src/line.rs`), which run without a service of their own. */
export const HISTORY_NEWEST = 50;
const HISTORY_FAILED = 50;
/** Of a day. */
const HISTORY_STOPPED = 200;
const DAY_SECONDS = 24 * 60 * 60;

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
  /** What it runs behind `timeout` and the like. An older `turn` doesn't tell. */
  program: orNull(Schema.String),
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
  why: orNull(Schema.Unknown),
});
export type HistoryEntry = Omit<typeof HistoryEntry.Type, "why"> & {
  readonly why: TurnWhy | null;
};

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
  /** The main folders of all projects, by ID, with which `turn` knows a copy from a project. */
  known: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  projects: Schema.Array(
    Schema.Struct({
      ...Limits,
      folders: Schema.Array(
        // `turn` names a folder without a slash at its end, and people often don't.
        Schema.String.pipe(
          Schema.decode({
            decode: SchemaGetter.transform((folder: string) =>
              /^[a-z]:[\\/]/i.test(folder)
                ? folder.replaceAll("/", "\\").replace(/([^:])\\+$/, "$1")
                : folder.replace(/(.)\/+$/, "$1"),
            ),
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

/**
 * What the page keeps of all that ended, the newest first: beside the newest, what was stopped or
 * gave up in the last day, and the newest that failed by themselves, which many do.
 */
const worthKeeping = (entries: ReadonlyArray<HistoryEntry>, now: number) => {
  let [newest, failed, stopped] = [HISTORY_NEWEST, HISTORY_FAILED, HISTORY_STOPPED];
  return entries.filter(({ how, outOfMemory, ended }) => {
    const isNewest = newest-- > 0;
    if (!outOfMemory && how === "ok") return isNewest;
    if (!outOfMemory && (how === "failed" || how === "not-started"))
      return failed-- > 0 || isNewest;
    return (now - ended < DAY_SECONDS && stopped-- > 0) || isNewest;
  });
};

/** Reads the whole file once, which holds days, and then only what is new in it. */
export const makeHistoryReader = (file: string) => {
  let inode: bigint | undefined;
  let offset = 0;
  let rest = "";
  let entries: ReadonlyArray<HistoryEntry> = [];
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const stat = yield* fileSystem.stat(file);
    const size = Number(stat.size);
    // `turn` puts a shorter one in its place when it gets too long.
    if (inode !== Option.getOrUndefined(stat.ino) || size < offset) {
      inode = Option.getOrUndefined(stat.ino);
      offset = 0;
      rest = "";
      entries = [];
    }
    if (size === offset) return entries;
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const start = offset;
    offset = size;
    yield* fileSystem.stream(file, { offset: start, bytesToRead: size - start }).pipe(
      Stream.decodeText,
      Stream.runForEach((text) =>
        Effect.sync(() => {
          const lines = (rest + text).split("\n");
          rest = lines.pop() ?? "";
          const added = lines.flatMap((line) =>
            Option.toArray(decodeHistoryEntry(line)).map((entry): HistoryEntry => ({
              ...entry,
              why: Option.getOrNull(decodeWhy(entry.why)),
            })),
          );
          entries = worthKeeping([...added.toReversed(), ...entries], now);
        }),
      ),
    );
    return entries;
  }).pipe(
    Effect.catch(() =>
      Effect.sync(() => {
        inode = undefined;
        return entries;
      }),
    ),
  );
};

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
export const automaticTotal = (processors: number) => Math.max(1, Math.floor(processors / 2));

/**
 * The folder `turn` names a project by: worktrees and submodules belong to the main one. Read from
 * Git's own files, because this runs for every project and must not start a program for each.
 */
export const mainFolder = Effect.fnUntraced(function* (folder: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const read = (file: string) => fileSystem.readFileString(file).pipe(Effect.option);
  const isWindows = (yield* HostProcess.Platform) === "win32";
  const realPath = (written: string) =>
    isWindows
      ? // Effect's keeps the case a path was written in, and `turn` names it as the disk has it.
        Effect.promise(() => NodeFSP.realpath(written).catch(() => written))
      : fileSystem.realPath(written).pipe(Effect.orElseSucceed(() => written));
  const here = yield* realPath(folder);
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
    const real = yield* realPath(shared);
    return { folder: path.basename(real) === ".git" ? path.dirname(real) : real, isSubmodule };
  }
  return { folder: here, isSubmodule: false };
});
