import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

/** Hides our links and not a person's own folder with such a name, which Git tells from a link. */
const EXCLUDED = [".agents/skills/moorage-*", "!.agents/skills/moorage-*/"];
const PREFIX = "moorage-";
/** On Windows a skill is a copy, and this file in it names the folder it was copied from. */
const SOURCE_FILE = ".moorage-source";

interface StageInput {
  readonly worktree: string;
  /** The project's own folder. It belongs to the person, so nothing is put there. */
  readonly projectRoot: string;
  /** Skill name to the folder that holds the right version, directly inside `bundlesRoot`. */
  readonly skills: ReadonlyMap<string, string>;
}

/**
 * Puts skills in `.agents/skills/moorage-<name>` of a linked worktree, where Codex, Cursor and
 * OpenCode look, and takes away those that no longer belong. The folder can hold a person's own work
 * and a branch can turn it into a link that leads anywhere, so this removes only what it made itself
 * and never goes outside the worktree.
 */
export const make = Effect.fnUntraced(function* (bundlesRoot: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const isWindows = (yield* HostProcess.Platform) === "win32";
  const lock = yield* KeyedLock.make<string>();

  const same = (left: string, right: string) =>
    isWindows ? left.toLowerCase() === right.toLowerCase() : left === right;
  const realPath = (target: string) =>
    fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => null));

  const git = Effect.fnUntraced(function* (cwd: string, args: ReadonlyArray<string>) {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make("git", [...args], { cwd, stdin: "ignore", stderr: "ignore" }),
        );
        const [stdout, exitCode] = yield* Effect.all(
          [handle.stdout.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode],
          { concurrency: "unbounded" },
        );
        return Number(exitCode) === 0 ? stdout : null;
      }),
    ).pipe(Effect.orElseSucceed(() => null));
  });

  /** The folder an entry shows, or null for one this server did not make. */
  const sourceOf = Effect.fnUntraced(function* (entry: string) {
    const source = yield* (
      isWindows
        ? fileSystem.readFileString(path.join(entry, SOURCE_FILE))
        : fileSystem.readLink(entry)
    ).pipe(Effect.orElseSucceed(() => null));
    return source !== null && same(path.dirname(source), bundlesRoot) ? source : null;
  });

  const removeEntry = Effect.fnUntraced(function* (entry: string) {
    // Not recursive: a folder that took the link's place in the meantime stays.
    if (!isWindows) return yield* fileSystem.remove(entry);
    // A file in use stops the rename as a whole, where a removal would leave half a skill.
    const aside = `${entry}.old`;
    yield* fileSystem.rename(entry, aside);
    yield* fileSystem.remove(aside, { recursive: true, force: true });
  });

  const addEntry = Effect.fnUntraced(function* (entry: string, source: string) {
    if (!isWindows) return yield* fileSystem.symlink(source, entry);
    yield* fileSystem.copy(source, entry);
    yield* fileSystem.writeFileString(path.join(entry, SOURCE_FILE), source);
  });

  /** Null outside a linked worktree's own top folder, or where Git does not answer. */
  const linkedWorktree = Effect.fnUntraced(function* (root: string) {
    const answer = yield* git(root, [
      "rev-parse",
      "--show-toplevel",
      "--git-dir",
      "--git-common-dir",
      "--git-path",
      "info/exclude",
    ]);
    const lines = answer?.trimEnd().split(/\r?\n/) ?? [];
    if (lines.length !== 4) return null;
    const [toplevel, gitDir, commonDir] = yield* Effect.forEach(lines.slice(0, 3), (line) =>
      realPath(path.resolve(root, line)),
    );
    return toplevel && gitDir && commonDir && same(toplevel, root) && !same(gitDir, commonDir)
      ? { excludeFile: path.resolve(root, lines[3]!) }
      : null;
  });

  const exclude = Effect.fnUntraced(function* (file: string) {
    const text = yield* fileSystem.readFileString(file).pipe(
      Effect.catchIf(
        ({ reason }) => reason._tag === "NotFound",
        () => Effect.succeed(""),
      ),
    );
    const present = new Set(text.split(/\r?\n/).map((line) => line.trim()));
    // On Windows ours are folders too.
    const missing = EXCLUDED.slice(0, isWindows ? 1 : 2).filter((line) => !present.has(line));
    if (missing.length === 0) return;
    yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
    const lineBreak = text === "" || text.endsWith("\n") ? "" : "\n";
    yield* fileSystem.writeFileString(file, `${lineBreak}${missing.join("\n")}\n`, { flag: "a" });
  });

  const stageUnlocked = Effect.fnUntraced(function* (root: string, input: StageInput) {
    const agentsFolder = path.join(root, ".agents");
    const skillsFolder = path.join(agentsFolder, "skills");
    const leadsTo = yield* realPath(skillsFolder);
    if (leadsTo === null ? input.skills.size === 0 : !same(leadsTo, skillsFolder)) return [];

    const present = new Map(
      yield* Effect.forEach(
        leadsTo === null
          ? []
          : (yield* fileSystem.readDirectory(skillsFolder)).filter((name) =>
              name.startsWith(PREFIX),
            ),
        (name) =>
          Effect.map(sourceOf(path.join(skillsFolder, name)), (source) => [name, source] as const),
      ),
    );
    const wanted = new Map(
      [...input.skills].map(([name, source]) => [`${PREFIX}${name}`, { name, source }]),
    );
    const stale = [...present].flatMap(([entry, source]) =>
      source !== null && source !== wanted.get(entry)?.source ? [entry] : [],
    );
    const missing = [...wanted].filter(([entry]) => !present.has(entry) || stale.includes(entry));
    const inPlace = [...wanted].flatMap(([entry, { name, source }]) =>
      present.get(entry) === source ? [name] : [],
    );
    if (stale.length === 0 && missing.length === 0) return inPlace;

    const worktree = yield* linkedWorktree(root);
    const listed = yield* worktree === null
      ? Effect.succeed(null)
      : git(root, ["ls-files", "-z", "--", ".agents/skills"]);
    if (worktree === null || listed === null) return [];
    const tracked = new Set(listed.split("\0").map((file) => file.split("/")[2]));

    const kept = new Set<string>(
      yield* Effect.filter(stale, (entry) =>
        tracked.has(entry)
          ? Effect.succeed(true)
          : removeEntry(path.join(skillsFolder, entry)).pipe(
              Effect.as(false),
              Effect.catch((cause) =>
                Effect.logWarning("Could not take a skill out of a worktree.", {
                  entry,
                  cause,
                }).pipe(Effect.as(true)),
              ),
            ),
      ),
    );
    const adding = missing.filter(([entry]) => !tracked.has(entry) && !kept.has(entry));
    if (adding.length === 0) return inPlace;

    yield* lock.withLock(worktree.excludeFile, exclude(worktree.excludeFile));
    // One at a time: made in one go, a link in between would be followed out of the worktree.
    for (const folder of [agentsFolder, skillsFolder]) {
      yield* fileSystem.makeDirectory(folder).pipe(Effect.ignore);
      const real = yield* realPath(folder);
      if (real === null || !same(real, folder)) return inPlace;
    }
    const added = yield* Effect.forEach(adding, ([entry, { name, source }]) =>
      addEntry(path.join(skillsFolder, entry), source).pipe(
        Effect.as([name]),
        Effect.catch((cause) =>
          Effect.logWarning("Could not put a skill in a worktree.", { entry, cause }).pipe(
            Effect.as([]),
          ),
        ),
      ),
    );
    return [...inPlace, ...added.flat()];
  });

  /** Answers the names an agent finds there now. What can't be done is logged and left as it was. */
  return Effect.fn("worktreeStaging.stage")(function* (
    input: StageInput,
  ): Effect.fn.Return<ReadonlyArray<string>> {
    const root = yield* realPath(input.worktree);
    const projectRoot = yield* realPath(input.projectRoot);
    if (root === null || (projectRoot !== null && same(root, projectRoot))) return [];
    return yield* lock.withLock(root, stageUnlocked(root, input)).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not put a thread's skills in its worktree.", {
          worktree: root,
          cause,
        }).pipe(Effect.as([])),
      ),
    );
  });
});
