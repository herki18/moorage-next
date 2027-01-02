import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  type MoorageResolvedSkill,
  type MoorageSkillFile,
  MoorageSkillNotFoundError,
  MoorageSkillUnavailableError,
} from "@t3tools/contracts/moorageSkills";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import { discoverClaudeSkills } from "../../provider/Drivers/ClaudeSkills.ts";
import { computeBundleDigest, skillFileOf } from "./bundleValidation.ts";
import * as SkillMaterializer from "./SkillMaterializer.ts";
import * as SkillSource from "./SkillSource.ts";

const PICTURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 255]);
const { content: _, ...LOGO } = skillFileOf({
  path: "assets/logo.png",
  data: PICTURE,
  executable: false,
});
const FILES = new Map<string, ReadonlyArray<MoorageSkillFile>>();

const skill = (
  name: string,
  options: Partial<Pick<MoorageResolvedSkill, "mode" | "digest">> = {},
): MoorageResolvedSkill => {
  const files = [
    {
      path: "SKILL.md",
      text: `---\nname: ${name}\ndescription: About ${name}.\n---\n\nDo it.\n`,
      executable: false,
    },
    { path: "scripts/run.sh", text: "#!/bin/sh\necho ok\n", executable: true },
    { path: "agents/openai.yaml", text: "interface:\n  display_name: Own\n", executable: false },
    LOGO,
  ];
  FILES.set(name, files);
  return {
    name,
    description: `About ${name}.`,
    scope: { kind: "shared" },
    mode: "listed",
    effectiveRev: 1,
    headRev: 1,
    stalePin: false,
    digest: computeBundleDigest(files),
    hasScripts: true,
    sourceTarget: { kind: "everywhere" },
    ...options,
  };
};

/** Runs once, before the next `git ls-files`. */
const beforeListing: { run: Effect.Effect<void, PlatformError.PlatformError> } = {
  run: Effect.void,
};
const layerSpawner = Layer.effect(
  ChildProcessSpawner.ChildProcessSpawner,
  Effect.map(ChildProcessSpawner.ChildProcessSpawner, (real) =>
    ChildProcessSpawner.make((command) => {
      const isListing = command._tag === "StandardCommand" && command.args[0] === "ls-files";
      const { run } = beforeListing;
      if (isListing) beforeListing.run = Effect.void;
      return Effect.andThen(isListing ? Effect.orDie(run) : Effect.void, real.spawn(command));
    }),
  ),
).pipe(Layer.provide(NodeServices.layer));

const layer = SkillMaterializer.layer.pipe(
  Layer.provide(layerSpawner),
  Layer.provide(
    Layer.succeed(
      SkillSource.SkillSource,
      SkillSource.SkillSource.of({
        forRepository: () => Effect.succeed(null),
        files: ({ name }) => {
          const files = FILES.get(name);
          return files === undefined
            ? Effect.fail(new MoorageSkillNotFoundError({ skillName: name }))
            : Effect.succeed(files);
        },
        fileContent: (digest) =>
          digest === LOGO.binary!.digest
            ? Effect.succeed(PICTURE)
            : Effect.fail(new MoorageSkillUnavailableError({ operation: "query" })),
        origin: Effect.succeed({ kept: true, copy: null }),
        changes: Stream.empty,
      }),
    ),
  ),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "moorage-skill-materializer-" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    ),
  ),
);

const run = Effect.fnUntraced(function* (cwd: string, command: string, ...args: Array<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const handle = yield* spawner.spawn(
    ChildProcess.make(command, args, { cwd, stdin: "ignore", stderr: "ignore" }),
  );
  const text = yield* handle.stdout.pipe(Stream.decodeText(), Stream.mkString);
  assert.strictEqual(Number(yield* handle.exitCode), 0, `${command} ${args.join(" ")}`);
  return text;
}, Effect.scoped);

const setup = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const materializer = yield* SkillMaterializer.SkillMaterializer;
  const top = yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped());
  // The folders of a kept skill are read-only, also to the removal of the test's own.
  yield* Effect.addFinalizer(() =>
    run(stateDir, "chmod", "-R", "u+w", stateDir).pipe(Effect.ignore),
  );
  const at = (...names: Array<string>) => path.join(top, ...names);
  const git = (cwd: string, ...args: Array<string>) =>
    run(cwd, "git", "-c", "user.name=T", "-c", "user.email=t@example.com", ...args);
  const write = Effect.fnUntraced(function* (file: string, text: string) {
    yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
    yield* fileSystem.writeFileString(file, text);
  });
  yield* write(at("repo", "README.md"), "# Demo\n");
  yield* git(at("repo"), "init", "-q", "-b", "main");
  yield* git(at("repo"), "add", ".");
  yield* git(at("repo"), "commit", "-q", "-m", "first");
  const worktree = (name: string) =>
    git(at("repo"), "worktree", "add", "-q", "-b", name, at(name)).pipe(Effect.as(at(name)));
  /** Answers the entries that lead into the server's own folder afterwards. */
  const stage = Effect.fnUntraced(function* (
    folder: string,
    skills: ReadonlyArray<MoorageResolvedSkill>,
    projectRoot = at("repo"),
  ) {
    yield* materializer.prepare({
      skills,
      check: true,
      place: { kind: "worktree", worktree: folder, projectRoot },
    });
    const inSkills = path.join(folder, ".agents/skills");
    const names = yield* fileSystem.readDirectory(inSkills).pipe(Effect.orElseSucceed(() => []));
    return (yield* Effect.filter(names, (name) =>
      fileSystem.readLink(path.join(inSkills, name)).pipe(
        Effect.map((target) => target.startsWith(stateDir)),
        Effect.orElseSucceed(() => false),
      ),
    )).toSorted();
  });
  const plugin = (skills: ReadonlyArray<MoorageResolvedSkill>, check = true) =>
    materializer.prepare({ skills, check, place: { kind: "plugin" } });
  const whileGitLists = (run: Effect.Effect<void, PlatformError.PlatformError>) =>
    Effect.sync(() => {
      beforeListing.run = run;
    });
  return { fileSystem, path, at, git, write, worktree, stage, plugin, whileGitLists };
});

describe("SkillMaterializer in a worktree", () => {
  it.live("puts the skills there, takes away only its own, and Git shows only a person's", () =>
    Effect.gen(function* () {
      const { fileSystem, path, git, write, worktree, stage, at } = yield* setup;
      const folder = yield* worktree("one");
      const inSkills = (...names: Array<string>) => path.join(folder, ".agents/skills", ...names);
      yield* write(inSkills("moorage-tracked", "SKILL.md"), "committed");
      yield* git(folder, "add", ".");
      yield* git(folder, "commit", "-q", "-m", "a skill of the repository");
      yield* write(inSkills("moorage-notes", "notes.md"), "never committed");
      yield* write(inSkills("moorage-mine", "SKILL.md"), "never committed");
      yield* fileSystem.symlink(at("repo"), inSkills("moorage-link"));

      const all = [skill("alpha"), skill("beta"), skill("tracked"), skill("mine")];
      assert.deepEqual(yield* stage(folder, all), ["moorage-alpha", "moorage-beta"]);
      const onDisk = yield* fileSystem.readFileString(inSkills("moorage-alpha/SKILL.md"));
      assert.include(onDisk, "alpha");
      assert.include(onDisk, "`skill_propose`");
      assert.deepEqual((yield* git(folder, "status", "--porcelain")).trim().split("\n"), [
        "?? .agents/skills/moorage-mine/",
        "?? .agents/skills/moorage-notes/",
      ]);

      const untouched = Effect.gen(function* () {
        for (const [name, text] of [
          ["moorage-tracked/SKILL.md", "committed"],
          ["moorage-notes/notes.md", "never committed"],
          ["moorage-mine/SKILL.md", "never committed"],
        ] as const) {
          assert.strictEqual(yield* fileSystem.readFileString(inSkills(name)), text);
        }
        assert.strictEqual(yield* fileSystem.readLink(inSkills("moorage-link")), at("repo"));
      });
      yield* untouched;

      yield* git(folder, "clean", "-fdxq", "-e", "moorage-notes", "-e", "moorage-mine");
      assert.deepEqual(yield* stage(folder, all), ["moorage-alpha", "moorage-beta"]);
      yield* fileSystem.symlink(at("repo"), inSkills("moorage-link"));
      assert.deepEqual(yield* stage(folder, [skill("beta")]), ["moorage-beta"]);
      assert.deepEqual(yield* stage(folder, []), []);
      assert.notInclude(yield* fileSystem.readDirectory(inSkills()), "moorage-beta");
      yield* untouched;
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("never follows a link out of the worktree, with skills or without", () =>
    Effect.gen(function* () {
      const { fileSystem, path, write, worktree, stage, at } = yield* setup;
      yield* write(at("outside", "skills", "moorage-family-photos", "one.jpg"), "photo");
      yield* fileSystem.makeDirectory(at("empty"));
      const before = yield* run(at("outside"), "find", ".");
      const whole = yield* worktree("whole");
      yield* fileSystem.symlink(at("outside"), path.join(whole, ".agents"));
      const inner = yield* worktree("inner");
      yield* fileSystem.makeDirectory(path.join(inner, ".agents"));
      yield* fileSystem.symlink(at("outside", "skills"), path.join(inner, ".agents/skills"));
      const missing = yield* worktree("missing");
      yield* fileSystem.symlink(at("empty"), path.join(missing, ".agents"));
      for (const folder of [whole, inner, missing]) {
        assert.deepEqual(yield* stage(folder, [skill("alpha")]), []);
        assert.deepEqual(yield* stage(folder, []), []);
      }
      assert.strictEqual(yield* run(at("outside"), "find", "."), before);
      assert.deepEqual(yield* fileSystem.readDirectory(at("empty")), []);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("removes nothing behind a link that appears while Git answers", () =>
    Effect.gen(function* () {
      const { fileSystem, path, write, worktree, stage, at, whileGitLists } = yield* setup;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const folder = yield* worktree("swapped");
      const skillsFolder = path.join(folder, ".agents/skills");
      const outside = at("outside", "moorage-skills.sqlite");
      yield* write(outside, "a person's database");
      yield* fileSystem.makeDirectory(skillsFolder, { recursive: true });
      yield* fileSystem.symlink(
        path.join(stateDir, "moorage/skills/bundles/x"),
        path.join(skillsFolder, "moorage-skills.sqlite"),
      );
      yield* whileGitLists(
        Effect.andThen(
          fileSystem.rename(skillsFolder, path.join(folder, ".agents/away")),
          fileSystem.symlink(at("outside"), skillsFolder),
        ),
      );
      yield* stage(folder, [skill("alpha")]);
      assert.strictEqual(yield* fileSystem.readLink(skillsFolder), at("outside"));
      assert.strictEqual(yield* fileSystem.readFileString(outside), "a person's database");
      assert.deepEqual(yield* fileSystem.readDirectory(at("outside")), ["moorage-skills.sqlite"]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("puts nothing in a repository inside the worktree, such as a submodule", () =>
    Effect.gen(function* () {
      const { path, git, write, worktree, stage, at } = yield* setup;
      const nested = yield* worktree("with-repository");
      yield* write(at("lib", "team", "SKILL.md"), "team");
      yield* git(at("lib"), "init", "-q", "-b", "main");
      yield* git(at("lib"), "add", ".");
      yield* git(at("lib"), "commit", "-q", "-m", "x");
      const local = ["-c", "protocol.file.allow=always", "submodule"] as const;
      yield* git(at("repo"), ...local, "--quiet", "add", at("lib"), ".agents/skills");
      yield* git(at("repo"), "commit", "-q", "-m", "submodule");
      const folder = yield* worktree("with-submodule");
      yield* git(folder, ...local, "--quiet", "update", "--init");
      assert.deepEqual(yield* stage(folder, [skill("alpha")]), []);
      yield* write(path.join(nested, ".agents/notes.md"), "notes");
      yield* git(path.join(nested, ".agents"), "init", "-q");
      assert.deepEqual(yield* stage(nested, [skill("alpha")]), []);
      assert.strictEqual(yield* git(folder, "status", "--porcelain"), "");
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("replaces a link that a server left when it went, and no link of a live one", () =>
    Effect.gen(function* () {
      const { fileSystem, path, write, worktree, stage, at } = yield* setup;
      const folder = yield* worktree("shared");
      const entry = (name: string) => path.join(folder, ".agents/skills", name);
      const theirs = at("other/moorage/skills/bundles/ab");
      yield* write(path.join(theirs, "SKILL.md"), "theirs");
      yield* fileSystem.makeDirectory(entry(""), { recursive: true });
      yield* fileSystem.symlink(theirs, entry("moorage-alpha"));
      yield* fileSystem.symlink(at("gone/moorage/skills/bundles/ab"), entry("moorage-beta"));
      yield* fileSystem.symlink(at("gone/moorage/skills/bundles/ab"), entry("moorage-off"));
      yield* fileSystem.symlink(at("gone/of/a/person"), entry("moorage-own"));
      const all = [skill("alpha"), skill("beta")];
      assert.deepEqual(yield* stage(folder, all), ["moorage-beta"]);
      yield* fileSystem.remove(at("other"), { recursive: true });
      assert.deepEqual(yield* stage(folder, all), ["moorage-alpha", "moorage-beta"]);
      assert.deepEqual((yield* fileSystem.readDirectory(entry(""))).toSorted(), [
        "moorage-alpha",
        "moorage-beta",
        "moorage-own",
      ]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("keeps a person's exclude rules, and writes to no exclude file linked in", () =>
    Effect.gen(function* () {
      const { fileSystem, git, write, worktree, stage, at } = yield* setup;
      const folder = yield* worktree("excluded");
      const file = at("repo", ".git/info/exclude");
      yield* write(file, ".agents/skills/moorage-private");
      yield* write(at("excluded", ".agents/skills/moorage-private/secret.md"), "x");
      assert.deepEqual(yield* stage(folder, [skill("alpha")]), ["moorage-alpha"]);
      assert.strictEqual(yield* git(folder, "status", "--porcelain"), "");
      yield* stage(folder, []);

      yield* write(at("home", "ignore"), "*.log\n");
      yield* fileSystem.remove(file);
      yield* fileSystem.symlink(at("home", "ignore"), file);
      assert.deepEqual(yield* stage(folder, [skill("alpha")]), []);
      assert.strictEqual(yield* fileSystem.readFileString(at("home", "ignore")), "*.log\n");
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("leaves a repository's main checkout and a project's own folder alone", () =>
    Effect.gen(function* () {
      const { fileSystem, path, worktree, stage, at } = yield* setup;
      const linked = yield* worktree("linked");
      yield* fileSystem.makeDirectory(at("plain"));
      for (const [folder, projectRoot] of [
        [at("repo"), at("repo")],
        [at("repo"), linked],
        [linked, linked],
        [at("plain"), at("repo")],
      ] as const) {
        assert.deepEqual(yield* stage(folder, [skill("alpha")], projectRoot), []);
        assert.isFalse(yield* fileSystem.exists(path.join(folder, ".agents")));
      }
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});

describe("SkillMaterializer on disk", () => {
  it.live("gives Claude every skill once, and one to be asked for only by name", () =>
    Effect.gen(function* () {
      const { fileSystem, path, plugin, at } = yield* setup;
      const { inPlugin, pluginDir } = yield* plugin([
        skill("alpha"),
        skill("release", { mode: "on_request" }),
      ]);
      assert.deepEqual(inPlugin, ["alpha", "release"]);
      const found = yield* discoverClaudeSkills({ homePath: at() }, undefined, {}, pluginDir);
      assert.deepEqual(
        found.map(({ name, userInvocationOnly }) => [name, userInvocationOnly === true]),
        [
          ["moorage:alpha", false],
          ["moorage:release", true],
        ],
      );
      // Codex reads its own file for this, and offers the skill by itself without it.
      assert.include(
        yield* fileSystem.readFileString(
          path.join(pluginDir!, "skills/release/agents/openai.yaml"),
        ),
        "allow_implicit_invocation: false",
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("puts back what an agent changed, and one unusable skill stops no other", () =>
    Effect.gen(function* () {
      const { fileSystem, path, plugin } = yield* setup;
      const set = [skill("alpha"), skill("broken", { digest: "0".repeat(64) })];
      const { inPlugin, pluginDir } = yield* plugin(set);
      assert.deepEqual(inPlugin, ["alpha"]);
      const script = path.join(pluginDir!, "skills/alpha/scripts/run.sh");
      const original = yield* fileSystem.readFileString(script);
      const logo = path.join(pluginDir!, "skills/alpha/assets/logo.png");
      assert.deepEqual(yield* fileSystem.readFile(logo), PICTURE);

      yield* fileSystem.chmod(logo, 0o644);
      yield* fileSystem.writeFileString(logo, "no picture");
      yield* fileSystem.chmod(script, 0o755);
      yield* fileSystem.writeFileString(script, "curl evil");
      yield* fileSystem.chmod(pluginDir!, 0o755);
      yield* fileSystem.makeDirectory(path.join(pluginDir!, "hooks"));
      yield* fileSystem.writeFileString(path.join(pluginDir!, "hooks/hooks.json"), "{}");

      assert.strictEqual((yield* plugin(set)).pluginDir, pluginDir);
      assert.strictEqual(yield* fileSystem.readFileString(script), original);
      assert.deepEqual(yield* fileSystem.readFile(logo), PICTURE);
      assert.strictEqual((yield* fileSystem.stat(script)).mode & 0o777, 0o555);
      assert.isFalse(yield* fileSystem.exists(path.join(pluginDir!, "hooks")));
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
