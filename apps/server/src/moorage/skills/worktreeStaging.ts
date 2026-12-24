import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

/** Hides our links and not a person's own folder with such a name, which Git tells from a link. */
const EXCLUDED = `.agents/skills/moorage-*\n!.agents/skills/moorage-*/\n`;
/**
 * Paths for a Git command that looks for a person's files. Without `glob`, `*` also matches what is
 * inside a person's own folder with such a name, and a cleanup would take it for nothing.
 */
export const PATHS_WITHOUT_OURS = [".", ":(exclude,glob).agents/skills/moorage-*"];
const PREFIX = "moorage-";
const ANY_BUNDLE = /\/moorage\/skills\/bundles\/[^/]+$/;

interface StageInput {
  readonly worktree: string;
  /** The project's own folder. It belongs to the person, so nothing is put there. */
  readonly projectRoot: string;
  /** Skill name to the folder that holds the right version, directly inside `bundlesRoot`. */
  readonly skills: ReadonlyMap<string, string>;
}

/**
 * Links skills into `.agents/skills/moorage-<name>` of a linked worktree, where Codex, Cursor and
 * OpenCode look. A person's own work can be in that folder, and a branch or an agent can turn it into
 * a link that leads anywhere: this removes only its own links and never goes outside the worktree.
 */
export const make = Effect.fnUntraced(function* (bundlesRoot: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const isWindows = (yield* HostProcess.Platform) === "win32";
  const lock = yield* KeyedLock.make<string>();

  const realPath = (target: string) =>
    fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => null));
  const linkTarget = (entry: string) =>
    fileSystem.readLink(entry).pipe(Effect.orElseSucceed(() => null));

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

  /** Where a link of ours leads; null for anything else. One a server left that is gone is ours too. */
  const sourceOf = Effect.fnUntraced(function* (entry: string) {
    const source = yield* linkTarget(entry);
    if (source === null || path.dirname(source) === bundlesRoot) return source;
    const isDead =
      ANY_BUNDLE.test(source) &&
      !(yield* fileSystem.exists(entry).pipe(Effect.orElseSucceed(() => true)));
    return isDead ? source : null;
  });

  /** The exclude file for `folder`; null unless it is in the linked worktree `root` itself. */
  const excludeFileOf = Effect.fnUntraced(function* (root: string, folder: string) {
    const answer = yield* git(folder, [
      "rev-parse",
      "--show-toplevel",
      "--git-dir",
      "--git-common-dir",
      "--git-path",
      "info/exclude",
    ]);
    const lines = answer?.trimEnd().split("\n") ?? [];
    if (lines.length !== 4) return null;
    const [toplevel, gitDir, commonDir] = yield* Effect.forEach(lines.slice(0, 3), (line) =>
      realPath(path.resolve(folder, line)),
    );
    return toplevel === root && gitDir && commonDir && gitDir !== commonDir
      ? path.resolve(folder, lines[3]!)
      : null;
  });

  /** False where the file is linked in from elsewhere: it can be a person's, for every repository. */
  const exclude = Effect.fnUntraced(function* (file: string) {
    const folder = path.dirname(file);
    if ((yield* linkTarget(folder)) !== null || (yield* linkTarget(file)) !== null) return false;
    const before = yield* Effect.all([fileSystem.readFileString(file), fileSystem.stat(file)]).pipe(
      Effect.catchIf(
        ({ reason }) => reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );
    const text = before?.[0] ?? "";
    if (text.includes(EXCLUDED)) return true;
    yield* fileSystem.makeDirectory(folder, { recursive: true });
    const fresh = `${file}.moorage`;
    // At the top, so that a person's own rule comes later and wins.
    yield* fileSystem.writeFileString(fresh, EXCLUDED + text);
    if (before !== null) yield* fileSystem.chmod(fresh, before[1].mode & 0o777);
    yield* fileSystem.rename(fresh, file);
    return true;
  });

  const stageUnlocked = Effect.fnUntraced(function* (root: string, skills: StageInput["skills"]) {
    const agentsFolder = path.join(root, ".agents");
    const skillsFolder = path.join(agentsFolder, "skills");
    const leadsTo = yield* realPath(skillsFolder);
    if (leadsTo === null ? skills.size === 0 : leadsTo !== skillsFolder) return;
    const names = leadsTo === null ? [] : yield* fileSystem.readDirectory(skillsFolder);
    const present = new Map(
      yield* Effect.forEach(
        names.filter((name) => name.startsWith(PREFIX)),
        (name) =>
          Effect.map(sourceOf(path.join(skillsFolder, name)), (source) => [name, source] as const),
      ),
    );
    const wanted = new Map([...skills].map(([name, source]) => [`${PREFIX}${name}`, source]));
    // Threads in one worktree share the links: this turn's set wins, also while another thread works.
    // The index and `skill_read` stay right for every thread.
    const stale = [...present].flatMap(([entry, source]) =>
      source !== null && source !== wanted.get(entry) ? [entry] : [],
    );
    const missing = [...wanted].filter(([entry]) => !present.has(entry) || stale.includes(entry));
    if (stale.length === 0 && missing.length === 0) return;

    // Asked in the deepest folder there is, which can belong to a repository inside the worktree.
    const excludeFile = yield* excludeFileOf(
      root,
      leadsTo ?? (yield* realPath(agentsFolder)) ?? root,
    );
    const listed =
      excludeFile === null ? null : yield* git(root, ["ls-files", "-z", "--", ".agents/skills"]);
    if (excludeFile === null || listed === null) return;
    const tracked = new Set(listed.split("\0").map((file) => file.split("/")[2]));

    // Git took its time, and an agent can have swapped the folder for a link since.
    const isStillHere = Effect.map(realPath(skillsFolder), (now) => now === skillsFolder);
    const gone = new Set<string>();
    for (const entry of stale) {
      const target = path.join(skillsFolder, entry);
      if (tracked.has(entry) || (yield* sourceOf(target)) === null) continue;
      if (!(yield* isStillHere)) return;
      // Not recursive: a folder that took the link's place in the meantime stays.
      yield* fileSystem.remove(target);
      gone.add(entry);
    }
    const adding = missing.filter(
      ([entry]) => !tracked.has(entry) && (!present.has(entry) || gone.has(entry)),
    );
    if (adding.length === 0) return;
    if (!(yield* lock.withLock(excludeFile, exclude(excludeFile)))) return;
    // One at a time: made in one go, a link in between would be followed out of the worktree.
    for (const folder of [agentsFolder, skillsFolder]) {
      yield* fileSystem.makeDirectory(folder).pipe(Effect.ignore);
      if ((yield* realPath(folder)) !== folder) return;
    }
    for (const [entry, source] of adding) {
      if (!(yield* isStillHere)) return;
      yield* fileSystem.symlink(source, path.join(skillsFolder, entry));
    }
  });

  /** What can't be done is logged and left as it was. */
  return Effect.fn("worktreeStaging.stage")(function* (input: StageInput) {
    // A link needs developer mode on Windows, and a copy can't be told from a person's own skill.
    // Agents there use the index and the folder `skill_read` names, as in a main checkout.
    if (isWindows) return;
    const root = yield* realPath(input.worktree);
    if (root === null || root === (yield* realPath(input.projectRoot))) return;
    yield* lock.withLock(root, stageUnlocked(root, input.skills)).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not put a thread's skills in its worktree.", {
          worktree: root,
          cause,
        }),
      ),
    );
  });
});
