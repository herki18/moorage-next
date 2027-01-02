import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as ProductsDatabase from "../products/ProductsDatabase.ts";
import * as ProductStore from "../products/ProductStore.ts";
import * as LocalSkills from "./LocalSkills.ts";
import * as SkillsDatabase from "./SkillsDatabase.ts";
import * as SkillStore from "./SkillStore.ts";

const PERSON: MoorageWorkActor = { type: "person", name: null };
const skillMd = (name: string, body = "Follow this.") =>
  `---\nname: ${name}\ndescription: What ${name} does\n---\n\n${body}\n`;

const setup = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* Effect.flatMap(
    fileSystem.makeTempDirectoryScoped({ prefix: "local-skills-" }),
    fileSystem.realPath,
  );
  const write = Effect.fnUntraced(function* (file: string, content: string) {
    const target = path.join(root, file);
    yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
    yield* fileSystem.writeFileString(target, content);
  });
  const link = Effect.fnUntraced(function* (from: string, to: string) {
    const target = path.join(root, from);
    yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
    yield* fileSystem.symlink(path.join(root, to), target);
  });
  const context = yield* Layer.build(
    LocalSkills.layer.pipe(
      Layer.provideMerge(SkillStore.layer.pipe(Layer.provide(SkillsDatabase.layerMemory))),
      Layer.provideMerge(ProductStore.layer.pipe(Layer.provide(ProductsDatabase.layerMemory))),
      Layer.provide(
        // The real store, but with one project.
        Layer.effect(
          ProjectStore.ProjectStoreV2,
          Effect.map(ProjectStore.ProjectStoreV2, (real) =>
            ProjectStore.ProjectStoreV2.of({
              ...real,
              list: () =>
                Effect.succeed([
                  {
                    title: "App",
                    workspaceRoot: path.join(root, "app"),
                  } as ProjectStore.ProjectRow,
                ]),
            }),
          ),
        ).pipe(Layer.provide(ProjectStore.layer), Layer.provide(SqlitePersistence.layerMemory)),
      ),
      Layer.provide(
        Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
          resolve: () =>
            Effect.succeed({
              canonicalKey: "github.com/example/app",
              locator: {
                source: "git-remote",
                remoteName: "origin",
                remoteUrl: "https://github.com/example/app.git",
              },
            }),
        }),
      ),
      Layer.provide(Layer.succeed(HostProcess.HomeDirectory, path.join(root, "home"))),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "moorage-local-skills-" })),
      Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layerSecureRandom)),
    ),
  );
  const provided = Effect.provideContext(context);
  const local = yield* provided(LocalSkills.LocalSkills);
  const products = yield* provided(ProductStore.ProductStore);
  const store = yield* provided(SkillStore.SkillStore);
  const { slug: product } = yield* products.addProduct({ name: "Suite" });
  yield* products.addProject({ product, repository: "github.com/example/app" });
  return { write, link, local, store };
}).pipe(Effect.withSpan("setup"));

it.layer(NodeServices.layer)("LocalSkills", (it) => {
  it.effect("lists a skill once, wherever agents have it, and adds it as it was shown", () =>
    Effect.gen(function* () {
      const { write, link, local, store } = yield* setup;
      yield* write("plugins/lint/SKILL.md", skillMd("lint"));
      yield* write("plugins/lint/agents/openai.yaml", "interface: {}\n");
      yield* link("home/.claude/skills/lint", "plugins/lint");
      yield* link("home/.codex/skills/lint", "plugins/lint");
      // A copy without the file for Codex, and in the repository.
      yield* write("app/.claude/skills/lint/SKILL.md", skillMd("lint"));
      yield* write("app/skills/ship/SKILL.md", skillMd("ship"));
      yield* write("app/.agents/skills/ship/SKILL.md", skillMd("ship", "Another text."));
      // What agents got from here is no skill of their own.
      yield* write("state/moorage/skills/bundles/abc/SKILL.md", skillMd("ours"));
      yield* link("app/.agents/skills/moorage-ours", "state/moorage/skills/bundles/abc");

      const { skills } = yield* local.list;
      const [lint, ...ships] = skills.toSorted((left, right) => (left.name < right.name ? -1 : 1));
      assert.deepStrictEqual(
        lint!.places.map(({ repository, project }) => [repository, project]),
        [
          [null, null],
          [null, null],
          ["App", "app"],
        ],
      );
      assert.strictEqual(lint!.path, "~/.claude/skills/lint");
      assert.deepStrictEqual(
        ships.map(({ name }) => name),
        ["ship", "ship"],
      );

      const shown = { path: lint!.path, digest: lint!.digest };
      const scope = { kind: "project", slug: "app" } as const;
      const [added] = (yield* local.add(
        { skills: [{ ...shown, scope }], replacesOwn: true },
        PERSON,
      )).skills;
      assert.strictEqual(added!.replacesOwn, true);
      assert.strictEqual((yield* store.resolveForProject("app")).skills[0]?.replacesOwn, true);
      const again = yield* local.list;
      assert.strictEqual(again.skills.find(({ name }) => name === "lint")?.problem, "kept");

      const ship = { path: ships[0]!.path, digest: ships[0]!.digest, scope };
      yield* write("app/.agents/skills/ship/SKILL.md", skillMd("ship", "Changed since."));
      yield* write("app/skills/ship/SKILL.md", skillMd("ship", "Changed since."));
      const refused = yield* local.add({ skills: [ship] }, PERSON).pipe(Effect.flip);
      assert.strictEqual(refused._tag, "MoorageLocalSkillChangedError");
    }),
  );

  it.effect("reads nothing outside the skills it lists", () =>
    Effect.gen(function* () {
      const { write, link, local } = yield* setup;
      yield* write("secret/key.txt", "private");
      yield* write("secret/SKILL.md", skillMd("secret"));
      yield* write("home/.claude/skills/lint/SKILL.md", skillMd("lint"));
      yield* link("home/.claude/skills/lint/key.txt", "secret/key.txt");
      yield* link("home/.claude/skills/lint/more", "secret");
      yield* link("home/.claude/skills/linked/SKILL.md", "secret/SKILL.md");

      const [lint, linked] = (yield* local.list).skills;
      assert.deepInclude(linked!, { problem: "invalid", detail: "skill-md-is-link", fileCount: 0 });
      assert.deepStrictEqual(lint!.leftOut, ["key.txt", "more"]);
      const { files } = yield* local.read({ path: lint!.path, digest: lint!.digest });
      assert.deepStrictEqual(
        files.map(({ path }) => path),
        ["SKILL.md"],
      );
      for (const path of ["~/.claude/skills/lint/more", "~/../secret", "/etc"]) {
        const refused = yield* local.read({ path, digest: lint!.digest }).pipe(Effect.flip);
        assert.strictEqual(refused._tag, "MoorageLocalSkillChangedError", path);
      }
    }),
  );
});
