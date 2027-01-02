import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/** Runs Git in a folder and gives its output, null when Git exits with an error. */
type ReadGit = (
  cwd: string,
  args: ReadonlyArray<string>,
  stdin?: string,
) => Effect.Effect<string | null>;

const OWN_FETCH = "+refs/heads/*:refs/remotes/origin/*";
const REMOTE_HEAD = "refs/remotes/origin/HEAD";
// Git marks one by its remote, and only some versions by the extension too.
const PARTIAL_CLONE = "^(extensions\\.partialclone|remote\\..+\\.(promisor|partialclonefilter))$";

/**
 * Gives a new worktree's submodules the history that the main checkout already holds; Git would clone
 * it again for each worktree. Hard links, not `--reference`, so it outlives the main checkout's copy.
 */
export const makeSeedSubmodules = Effect.fn("makeSeedSubmodules")(function* (git: ReadGit) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const exists = (file: string) => fileSystem.exists(file).pipe(Effect.orElseSucceed(() => true));

  return Effect.fn("seedSubmodules")(function* (worktreePath: string) {
    const folders = yield* git(worktreePath, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
      "--git-dir",
    ]);
    const [commonDir, gitDir] = folders?.trim().split(/\r?\n/) ?? [];
    if (!commonDir || !gitDir || commonDir === gitDir) return;

    const declared = yield* git(worktreePath, [
      "config",
      "-z",
      "--name-only",
      "--blob",
      "HEAD:.gitmodules",
      "--get-regexp",
      "^submodule\\..*\\.path$",
    ]);
    const names = (declared ?? "")
      .split("\0")
      .map((key) => key.slice("submodule.".length, -".path".length))
      // Git refuses such a name too: it would lead out of the folder.
      .filter((name) => name !== "" && !name.split(/[/\\]/).includes(".."));

    const seed = Effect.fnUntraced(function* (name: string) {
      const source = path.join(commonDir, "modules", name);
      const target = path.join(gitDir, "modules", name);
      if (!(yield* fileSystem.exists(path.join(source, "objects")))) return;
      if (yield* exists(target)) return;
      // Such a repository does not hold all of its own history.
      if (yield* exists(path.join(source, "shallow"))) return;
      if (yield* exists(path.join(source, "objects", "info", "alternates"))) return;
      if ((yield* git(source, ["config", "--get-regexp", PARTIAL_CLONE])) !== null) return;
      const url = (yield* git(worktreePath, ["config", "--get", `submodule.${name}.url`]))?.trim();
      if (!url) return;

      // Git takes a finished repository at `target` for the submodule's own, so it gets that name last.
      const draft = `${target}.t3-seed`;
      yield* Effect.gen(function* () {
        yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
        const must = (args: ReadonlyArray<string>, stdin?: string) =>
          git(draft, args, stdin).pipe(
            Effect.filterOrFail(
              (output) => output !== null,
              () => `git ${args[0]} failed`,
            ),
          );
        const cloned = yield* git(commonDir, [
          "clone",
          "--quiet",
          "--bare",
          "--local",
          "-c",
          "remote.origin.fetch=+refs/remotes/origin/*:refs/remotes/origin/*",
          source,
          draft,
        ]);
        if (cloned === null) return yield* Effect.fail("git clone failed");
        // The main checkout's own branches are not the remote's, and a new clone has none of them.
        const branches = yield* must(["for-each-ref", "--format=delete %(refname)", "refs/heads"]);
        if (branches !== "") yield* must(["update-ref", "--stdin"], branches);
        yield* must(["config", "remote.origin.url", url]);
        yield* must(["config", "--replace-all", "remote.origin.fetch", OWN_FETCH]);
        const remoteHead = (yield* git(source, ["symbolic-ref", "--quiet", REMOTE_HEAD]))?.trim();
        yield* remoteHead
          ? must(["symbolic-ref", REMOTE_HEAD, remoteHead])
          : must(["update-ref", "--no-deref", "-d", REMOTE_HEAD]);
        // As new as a clone would be. Offline, `git submodule update` still has what was here.
        // Without Git's own clean-up, which would go on in the folder while it is renamed.
        yield* git(draft, [
          "-c",
          "maintenance.auto=false",
          "-c",
          "gc.auto=0",
          "fetch",
          "--quiet",
          "origin",
        ]);
        yield* must(["config", "core.bare", "false"]);
        yield* fileSystem.rename(draft, target);
      }).pipe(Effect.ensuring(fileSystem.remove(draft, { recursive: true }).pipe(Effect.ignore)));
    });

    yield* Effect.forEach(
      names,
      (name) =>
        seed(name).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("could not reuse the main checkout's submodule; Git will clone it", {
              worktreePath,
              name,
              cause,
            }),
          ),
        ),
      { discard: true },
    );
  });
});
