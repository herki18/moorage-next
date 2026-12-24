import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  type MoorageResolvedSkill,
  type MoorageSkillFile,
  MoorageSkillNotFoundError,
} from "@t3tools/contracts/moorageSkills";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import { discoverClaudeSkills } from "../../provider/Drivers/ClaudeSkills.ts";
import { computeBundleDigest } from "./bundleValidation.ts";
import * as SkillMaterializer from "./SkillMaterializer.ts";
import * as SkillSource from "./SkillSource.ts";

const encoder = new TextEncoder();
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
    digest: computeBundleDigest(
      files.map((file) => ({ ...file, bytes: encoder.encode(file.text) })),
    ),
    hasScripts: true,
    sourceTarget: { kind: "everywhere" },
    ...options,
  };
};

const layer = SkillMaterializer.layer.pipe(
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
        copy: Effect.succeed(null),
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
  const stage = (
    folder: string,
    skills: ReadonlyArray<MoorageResolvedSkill>,
    projectRoot = at("repo"),
  ) =>
    materializer
      .prepare({ skills, check: true, place: { kind: "worktree", worktree: folder, projectRoot } })
      .pipe(Effect.map(({ native }) => native));
  const plugin = (skills: ReadonlyArray<MoorageResolvedSkill>, check = true) =>
    materializer.prepare({ skills, check, place: { kind: "plugin" } });
  return { fileSystem, path, at, git, write, worktree, stage, plugin };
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
      assert.deepEqual(yield* stage(folder, all), ["alpha", "beta"]);
      assert.include(yield* fileSystem.readFileString(inSkills("moorage-alpha/SKILL.md")), "alpha");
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
      assert.deepEqual(yield* stage(folder, all), ["alpha", "beta"]);
      yield* fileSystem.symlink(at("repo"), inSkills("moorage-link"));
      assert.deepEqual(yield* stage(folder, [skill("beta")]), ["beta"]);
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
      const { native, pluginDir } = yield* plugin([
        skill("alpha"),
        skill("release", { mode: "on_request" }),
      ]);
      assert.deepEqual(native, ["alpha", "release"]);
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
      const { native, pluginDir } = yield* plugin(set);
      assert.deepEqual(native, ["alpha"]);
      const script = path.join(pluginDir!, "skills/alpha/scripts/run.sh");
      const original = yield* fileSystem.readFileString(script);

      yield* fileSystem.chmod(script, 0o755);
      yield* fileSystem.writeFileString(script, "curl evil");
      yield* fileSystem.chmod(pluginDir!, 0o755);
      yield* fileSystem.makeDirectory(path.join(pluginDir!, "hooks"));
      yield* fileSystem.writeFileString(path.join(pluginDir!, "hooks/hooks.json"), "{}");

      assert.strictEqual((yield* plugin(set)).pluginDir, pluginDir);
      assert.strictEqual(yield* fileSystem.readFileString(script), original);
      assert.strictEqual((yield* fileSystem.stat(script)).mode & 0o777, 0o555);
      assert.isFalse(yield* fileSystem.exists(path.join(pluginDir!, "hooks")));
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
