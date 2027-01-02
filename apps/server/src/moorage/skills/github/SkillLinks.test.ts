import * as NodeZlib from "node:zlib";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../../../config.ts";
import { copyDigest } from "../../copies/copyDigest.ts";
import * as SkillsDatabase from "../SkillsDatabase.ts";
import * as SkillStore from "../SkillStore.ts";
import { parseSkillLink } from "./skillLink.ts";
import * as SkillLinks from "./SkillLinks.ts";

const PERSON: MoorageWorkActor = { type: "person", name: null };
const FIRST = "1".repeat(40);
const SECOND = "2".repeat(40);
const EXECUTABLE = 0o100755;
const SYMLINK = 0o120777;

interface RepositoryFile {
  readonly path: string;
  readonly content: string | Uint8Array;
  readonly mode?: number;
}

const skillMd = (name: string, body = "Follow this.") =>
  `---\nname: ${name}\ndescription: What ${name} does\n---\n\n${body}\n`;

/** A stored zip as GitHub writes one: everything in one folder, a mode only where it is special. */
function archiveOf(files: ReadonlyArray<RepositoryFile>): Uint8Array {
  const entries: Array<Buffer> = [];
  const directory: Array<Buffer> = [];
  let offset = 0;
  for (const { path, content, mode } of files) {
    const name = Buffer.from(`repository-commit/${path}`);
    const data = Buffer.from(content);
    const shared = Buffer.alloc(26);
    shared.writeUInt16LE(20, 0);
    shared.writeUInt32LE(NodeZlib.crc32(data), 10);
    shared.writeUInt32LE(data.byteLength, 14);
    shared.writeUInt32LE(data.byteLength, 18);
    shared.writeUInt16LE(name.byteLength, 22);
    entries.push(Buffer.from("PK\u0003\u0004"), shared, name, data);
    const record = Buffer.alloc(14);
    record.writeUInt32LE(((mode ?? 0) * 0x10000) >>> 0, 6);
    record.writeUInt32LE(offset, 10);
    const madeBy = Buffer.from([20, mode === undefined ? 0 : 3]);
    directory.push(Buffer.from("PK\u0001\u0002"), madeBy, shared, record, name);
    offset += 30 + name.byteLength + data.byteLength;
  }
  const listed = Buffer.concat(directory);
  const end = Buffer.alloc(18);
  end.writeUInt16LE(files.length, 4);
  end.writeUInt16LE(files.length, 6);
  end.writeUInt32LE(listed.byteLength, 8);
  end.writeUInt32LE(offset, 12);
  return Buffer.concat([...entries, listed, Buffer.from("PK\u0005\u0006"), end]);
}

const packetLine = (text: string) => (text.length + 4).toString(16).padStart(4, "0") + text;

/** One public repository: its refs may be moved and its commits added while a test runs. */
const makeGitHub = () => {
  const refs = new Map([["refs/heads/main", FIRST]]);
  const commits = new Map<string, ReadonlyArray<RepositoryFile>>();
  const requests: Array<HttpClientRequest.HttpClientRequest> = [];
  const answer = (request: HttpClientRequest.HttpClientRequest): Response => {
    if (request.url === "https://github.com/acme/skills.git/git-upload-pack") {
      const lines = [
        `${refs.get("refs/heads/main")} HEAD symref-target:refs/heads/main\n`,
        ...[...refs].map(([ref, commit]) => `${commit} ${ref}\n`),
      ];
      return new Response(`${lines.map(packetLine).join("")}0000`);
    }
    const commit = /^https:\/\/codeload\.github\.com\/acme\/skills\/zip\/(.+)$/.exec(request.url);
    const files = commits.get(commit?.[1] ?? "");
    return files === undefined
      ? new Response("Not Found", { status: 404 })
      : new Response(Buffer.from(archiveOf(files)));
  };
  return { refs, commits, requests, answer };
};

const makeSetup = Effect.gen(function* () {
  const github = makeGitHub();
  const http = HttpClient.make((request) => {
    github.requests.push(request);
    return Effect.sync(() => HttpClientResponse.fromWeb(request, github.answer(request)));
  });
  const context = yield* Layer.build(
    SkillLinks.layer.pipe(
      Layer.provideMerge(SkillStore.layer),
      Layer.provide(SkillsDatabase.layerMemory),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "moorage-skill-links-" })),
      Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layerSecureRandom)),
    ),
  );
  const links = yield* SkillLinks.SkillLinks.pipe(Effect.provideContext(context));
  const store = yield* SkillStore.SkillStore.pipe(Effect.provideContext(context));
  return { github, links, store };
});

const LOGO = new Uint8Array([137, 80, 0, 1]);
const LOGO_DIGEST = copyDigest(LOGO);

const addLint = (links: SkillLinks.SkillLinks["Service"]) =>
  links.add(
    { link: "acme/skills", commit: FIRST, paths: ["skills/lint"], scope: { kind: "shared" } },
    PERSON,
  );

describe("parseSkillLink", () => {
  it("reads the ways people write a repository, folder or file", () => {
    const repository = { owner: "acme", name: "skills", rest: [], file: false };
    for (const link of [
      "acme/skills",
      " https://github.com/acme/skills/ ",
      "github.com/acme/skills.git",
      "git@github.com:acme/skills.git",
      "https://www.github.com/acme/skills?tab=readme-ov-file#top",
    ])
      assert.deepStrictEqual(parseSkillLink(link), repository, link);
    assert.deepStrictEqual(
      parseSkillLink("https://github.com/acme/skills/tree/feat/a/my%20skills"),
      {
        ...repository,
        rest: ["feat", "a", "my skills"],
      },
    );
    for (const link of [
      "https://github.com/acme/skills/blob/main/lint/SKILL.md",
      "https://raw.githubusercontent.com/acme/skills/main/lint/SKILL.md",
    ])
      assert.deepStrictEqual(parseSkillLink(link), {
        ...repository,
        rest: ["main", "lint", "SKILL.md"],
        file: true,
      });
  });

  it("refuses other hosts and what is no repository", () => {
    for (const link of [
      "https://gitlab.com/acme/skills",
      "https://github.com.evil.example/acme/skills",
      "https://github.com@evil.example/acme/skills",
      "https://github.com:8443/acme/skills",
      "file:///etc/passwd",
      "https://github.com/acme",
      "https://github.com/acme/..",
      "https://github.com/acme/skills/issues/4",
      "https://github.com/acme/skills/tree/main/%0Aref-prefix",
      "lint",
    ])
      assert.isNull(parseSkillLink(link), link);
  });
});

describe("SkillLinks", () => {
  it.effect(
    "lists what a repository holds, with what is left out and why a skill can't be added",
    () =>
      Effect.gen(function* () {
        const { github, links, store } = yield* makeSetup;
        yield* store.create(
          {
            name: "taken",
            scope: { kind: "shared" },
            files: [{ path: "SKILL.md", text: skillMd("taken"), executable: false }],
          },
          PERSON,
        );
        github.commits.set(FIRST, [
          { path: "README.md", content: "Skills" },
          { path: "skills/lint/SKILL.md", content: skillMd("lint") },
          { path: "skills/lint/scripts/run.sh", content: "#!/bin/sh\n", mode: EXECUTABLE },
          { path: "skills/lint/references/logo.png", content: LOGO },
          { path: "skills/lint/references/passwd", content: "/etc/passwd", mode: SYMLINK },
          { path: "skills/lint/assets/a.txt", content: "a" },
          { path: "skills/lint/.claude/a.json", content: "{}" },
          { path: "skills/lint/.claude/b.json", content: "{}" },
          { path: "skills/taken/SKILL.md", content: skillMd("taken") },
          { path: "skills/headless/SKILL.md", content: "No frontmatter" },
          { path: "skills/huge/SKILL.md", content: skillMd("huge") },
          { path: "skills/huge/references/all.md", content: "x".repeat(1024 * 1024 + 1) },
          { path: ".agents/skills/lint/SKILL.md", content: skillMd("lint") },
        ]);

        const content = yield* links.read({ link: "https://github.com/acme/skills" });
        assert.strictEqual(content.repository, "github.com/acme/skills");
        assert.strictEqual(content.ref, "main");
        assert.strictEqual(content.commit, FIRST);
        assert.deepStrictEqual(
          content.skills.map(({ path, problem, detail }) => ({ path, problem, detail })),
          [
            { path: ".agents/skills/lint", problem: null, detail: null },
            { path: "skills/headless", problem: "invalid", detail: "frontmatter-missing" },
            { path: "skills/huge", problem: "too-large", detail: null },
            { path: "skills/lint", problem: "name-taken", detail: null },
            { path: "skills/taken", problem: "name-taken", detail: null },
          ],
        );
        const lint = content.skills.find((skill) => skill.path === "skills/lint")!;
        assert.deepStrictEqual(lint.files, [
          { path: "SKILL.md", text: skillMd("lint"), executable: false },
          { path: "scripts/run.sh", text: "#!/bin/sh\n", executable: true },
          {
            path: "references/logo.png",
            text: "",
            executable: false,
            binary: { digest: LOGO_DIGEST, bytes: LOGO.byteLength },
          },
          { path: "assets/a.txt", text: "a", executable: false },
        ]);
        assert.deepStrictEqual(lint.leftOut, [".claude/", "references/passwd"]);
        yield* addLint(links);
        assert.deepStrictEqual(yield* store.fileContent(LOGO_DIGEST), LOGO);
        for (const { headers } of github.requests) assert.notProperty(headers, "authorization");
      }),
  );

  it.effect("takes the longest branch name that fits, and stays inside the linked folder", () =>
    Effect.gen(function* () {
      const { github, links } = yield* makeSetup;
      github.refs.set("refs/heads/feat/new", SECOND);
      github.commits.set(SECOND, [
        { path: "skills/lint/SKILL.md", content: skillMd("lint") },
        { path: "skills-old/lint/SKILL.md", content: skillMd("lint") },
      ]);
      const content = yield* links.read({
        link: "https://github.com/acme/skills/tree/feat/new/skills",
      });
      assert.strictEqual(content.ref, "feat/new");
      assert.deepStrictEqual(
        content.skills.map((skill) => skill.path),
        ["skills/lint"],
      );
    }),
  );

  it.effect("says why a link can't be used, and follows no redirect", () =>
    Effect.gen(function* () {
      const { github, links } = yield* makeSetup;
      github.commits.set(FIRST, [{ path: "docs/README.md", content: "Nothing" }]);
      const reasonFor = (link: string) =>
        links.read({ link }).pipe(
          Effect.flip,
          Effect.map((error) => ("reason" in error ? error.reason : error._tag)),
        );
      assert.strictEqual(yield* reasonFor("https://gitlab.com/acme/skills"), "not-github");
      assert.strictEqual(yield* reasonFor("acme/skills"), "no-skill");
      assert.strictEqual(yield* reasonFor("https://github.com/acme/skills/tree/gone"), "not-found");
      assert.strictEqual(
        yield* reasonFor("https://github.com/acme/skills/tree/main/gone"),
        "not-found",
      );
      assert.strictEqual(yield* reasonFor("acme/private"), "not-found");

      const before = github.requests.length;
      github.answer = () =>
        new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } });
      assert.strictEqual(yield* reasonFor("acme/skills"), "unreachable");
      assert.strictEqual(github.requests.length, before + 1);
      github.answer = () => new Response(null, { status: 429 });
      assert.strictEqual(yield* reasonFor("acme/skills"), "rate-limited");
      github.answer = () =>
        new Response("", { headers: { "content-length": String(1024 * 1024 * 1024) } });
      assert.strictEqual(yield* reasonFor("acme/skills"), "too-large");
    }),
  );

  it.effect("takes a commit only when it is the newest of a branch or tag", () =>
    Effect.gen(function* () {
      const { github, links, store } = yield* makeSetup;
      const files = [{ path: "skills/lint/SKILL.md", content: skillMd("lint") }];
      // GitHub answers for a stranger's pull request as if it were the repository's own commit.
      github.commits.set(FIRST, files);
      github.commits.set(SECOND, files);
      github.refs.set("refs/pull/999/head", SECOND);
      const stranger = `https://github.com/acme/skills/tree/${SECOND}`;
      for (const link of [stranger, stranger.slice(0, -30)]) {
        const refused = yield* links.read({ link }).pipe(Effect.flip);
        assert.deepInclude(refused, { reason: "not-on-a-branch" });
      }
      for (const link of [stranger, "acme/skills"]) {
        const refused = yield* links
          .add({ link, commit: SECOND, paths: ["skills/lint"], scope: { kind: "shared" } }, PERSON)
          .pipe(Effect.flip);
        assert.deepInclude(refused, { reason: "not-on-a-branch" });
      }
      assert.deepStrictEqual((yield* store.list()).skills, []);

      // The branch is what later versions are looked for on.
      const own = yield* links.read({ link: `https://github.com/acme/skills/tree/${FIRST}` });
      assert.deepInclude(own, { ref: "main", commit: FIRST });
      github.refs.set("refs/tags/v1", SECOND);
      assert.strictEqual((yield* links.read({ link: stranger })).ref, "v1");
    }),
  );

  it.effect(
    "keeps a skill inside another one apart, and says what a newer version leaves out",
    () =>
      Effect.gen(function* () {
        const { github, links, store } = yield* makeSetup;
        const files = [
          { path: "skills/lint/SKILL.md", content: skillMd("lint") },
          { path: "skills/lint/rules.md", content: "Rules" },
          { path: "skills/lint/run.ps1", content: "\ufeffWrite-Output 1\n" },
          { path: "skills/lint/sub/SKILL.md", content: skillMd("sub") },
          { path: "skills/lint/sub/run.sh", content: "echo sub\n" },
        ];
        github.commits.set(FIRST, files);
        github.commits.set(SECOND, files);
        const { skills } = yield* links.read({ link: "acme/skills" });
        assert.deepStrictEqual(skills[0]?.leftOut, ["sub/"]);
        yield* addLint(links);
        const kept = (yield* store.get("lint")).headFiles;
        assert.deepStrictEqual(
          kept.map((file) => file.path),
          ["SKILL.md", "rules.md", "run.ps1"],
        );
        assert.isTrue(kept[2]!.text.startsWith("\ufeff"));

        github.refs.set("refs/heads/main", SECOND);
        assert.isNull((yield* links.check({ name: "lint" }, PERSON)).proposal);

        const third = "3".repeat(40);
        github.commits.set(
          third,
          files.map((file) =>
            file.path === "skills/lint/rules.md" ? { ...file, mode: SYMLINK } : file,
          ),
        );
        github.refs.set("refs/heads/main", third);
        const { proposal } = yield* links.check({ name: "lint" }, PERSON);
        assert.include(proposal?.note, "rules.md");
      }),
  );

  it.effect("adds the commit that was shown, and all chosen skills or none", () =>
    Effect.gen(function* () {
      const { github, links, store } = yield* makeSetup;
      github.commits.set(FIRST, [
        { path: "skills/lint/SKILL.md", content: skillMd("lint", "Shown.") },
        { path: "skills/broken/SKILL.md", content: "No frontmatter" },
      ]);
      github.commits.set(SECOND, [
        { path: "skills/lint/SKILL.md", content: skillMd("lint", "Not shown.") },
      ]);
      yield* links.read({ link: "acme/skills" });
      github.refs.set("refs/heads/main", SECOND);

      yield* links
        .add(
          {
            link: "acme/skills",
            commit: FIRST,
            paths: ["skills/lint", "skills/broken"],
            scope: { kind: "shared" },
          },
          PERSON,
        )
        .pipe(Effect.flip);
      assert.deepStrictEqual((yield* store.list()).skills, []);

      const { skills } = yield* addLint(links);
      assert.deepStrictEqual(skills[0]?.source, {
        repository: "github.com/acme/skills",
        path: "skills/lint",
        ref: "main",
        commit: FIRST,
        takenRev: 1,
      });
      assert.include((yield* store.get("lint")).headFiles[0]!.text, "Shown.");
    }),
  );

  it.effect(
    "suggests a newer version, says when the skill was changed here, and changes nothing",
    () =>
      Effect.gen(function* () {
        const { github, links, store } = yield* makeSetup;
        const lint = (body: string) => [
          { path: "skills/lint/SKILL.md", content: skillMd("lint", body) },
        ];
        github.commits.set(FIRST, lint("Old."));
        github.commits.set(SECOND, lint("New."));
        yield* addLint(links);
        assert.isNull((yield* links.check({ name: "lint" }, PERSON)).proposal);

        github.refs.set("refs/heads/main", SECOND);
        const { proposal } = yield* links.check({ name: "lint" }, PERSON);
        assert.deepStrictEqual(proposal?.fromSource, { commit: SECOND, changedHere: false });
        assert.strictEqual((yield* store.get("lint")).skill.headRev, 1);

        yield* store.publish(
          {
            name: "lint",
            expectedHeadRev: 1,
            changes: [{ path: "SKILL.md", replace: { old: "Old.", new: "Ours." } }],
          },
          PERSON,
        );
        const changed = yield* links.check({ name: "lint" }, PERSON);
        assert.deepStrictEqual(changed.proposal?.fromSource, { commit: SECOND, changedHere: true });

        github.refs.delete("refs/heads/main");
        github.refs.set("refs/heads/trunk", SECOND);
        const gone = yield* links.check({ name: "lint" }, PERSON).pipe(Effect.flip);
        assert.deepInclude(gone, { _tag: "MoorageSkillLinkError", reason: "not-found" });
      }),
  );
});
