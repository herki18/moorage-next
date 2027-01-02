import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MoorageSkillFile } from "@t3tools/contracts/moorageSkills";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SessionStore from "../../auth/SessionStore.ts";
import { layerEnvironmentAuth } from "../../peer/PeerLinks.testkit.ts";
import { copyDigest } from "../copies/copyDigest.ts";
import * as ReceivedCopies from "../copies/ReceivedCopies.ts";
import { layerChoice } from "../mainServer/MainServerChoice.testkit.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
import * as ProductsDatabase from "../products/ProductsDatabase.ts";
import * as ProductStore from "../products/ProductStore.ts";
import { layerSource, skillCopySource } from "./skillCopy.ts";
import { encodeSkillFiles, SKILLS_COPY } from "./skillCopyFormat.ts";
import * as SkillsDatabase from "./SkillsDatabase.ts";
import { computeBundleDigest } from "./bundleValidation.ts";
import * as SkillSource from "./SkillSource.ts";
import * as SkillStore from "./SkillStore.ts";

const PERSON: MoorageWorkActor = { type: "person", name: null };
const FROM = { environmentId: EnvironmentId.make("environment:linux"), label: "Linux" };
const APP = "github.com/example/app";
const API = "github.com/example/api";

const skillMd = (name: string, body: string): MoorageSkillFile => ({
  path: "SKILL.md",
  text: `---\nname: ${name}\ndescription: About ${name}.\n---\n\n${body}\n`,
  executable: false,
});
const script: MoorageSkillFile = {
  path: "scripts/run.sh",
  text: "#!/bin/sh\necho ok\n",
  executable: true,
};

const layerLinux = layerSource.pipe(
  Layer.provide(layerChoice(true)),
  Layer.provideMerge(SkillStore.layer),
  Layer.provide(SkillsDatabase.layerMemory),
  Layer.provideMerge(ProductStore.layer.pipe(Layer.provide(ProductsDatabase.layerMemory))),
  Layer.provideMerge(layerEnvironmentAuth("moorage-skill-copy-linux-")),
  Layer.provideMerge(NodeCrypto.layerSecureRandom),
);
const layerLaptop = layerSource.pipe(
  Layer.provideMerge(ReceivedCopies.layer),
  Layer.provide(layerChoice(false)),
  Layer.provide(MoorageDatabase.layerMemory),
  Layer.provideMerge(layerEnvironmentAuth("moorage-skill-copy-laptop-")),
);

const setup = Effect.gen(function* () {
  const linux = yield* Layer.build(layerLinux);
  const laptop = yield* Layer.build(Layer.fresh(layerLaptop));
  const skills = Context.get(linux, SkillStore.SkillStore);
  const products = Context.get(linux, ProductStore.ProductStore);
  const copies = Context.get(laptop, ReceivedCopies.ReceivedCopies);
  const sessions = Context.get(laptop, SessionStore.SessionStore);
  const source = Context.get(laptop, SkillSource.SkillSource);
  const [home] = yield* skillCopySource.pipe(Effect.provide(linux));

  yield* products.addProduct({ name: "Wayfarer" });
  yield* products.addProject({ product: "wayfarer", repository: APP });
  yield* products.addProject({ product: "wayfarer", repository: API });
  const { sessionId } = yield* sessions.issue({ subject: "mcp-client", peerLink: true });
  /** What a round of the sender does; answers how many files it had to send. */
  const send = Effect.gen(function* () {
    const { body, blobs } = yield* home!.body;
    const request = { kind: SKILLS_COPY, digest: copyDigest(body), from: FROM, body, blobs };
    const answer = yield* copies.offer(request, sessionId);
    if (answer.status !== "missing") return 0;
    for (const digest of answer.blobs) {
      yield* copies.keepBlob(digest, (yield* home!.blob(digest))!, sessionId);
    }
    assert.deepEqual(yield* copies.offer(request, sessionId), { status: "current" });
    return answer.blobs.length;
  });
  /** Name, version and the text of SKILL.md, as a thread in that repository gets them. */
  const given = Effect.fnUntraced(function* (key: string) {
    const set = yield* source.forRepository(key);
    if (set === null) return null;
    return yield* Effect.forEach(set.skills, (skill) =>
      Effect.map(source.files(skill), (files): ReadonlyArray<unknown> => [
        skill.name,
        skill.effectiveRev,
        files
          .find(({ path }) => path === "SKILL.md")!
          .text.split("\n")
          .at(-2),
      ]),
    );
  });
  const create = (name: string, body: string) =>
    skills.create(
      {
        name,
        scope: { kind: "shared" },
        files: [skillMd(name, body), script],
        initialMode: "listed",
      },
      PERSON,
    );
  return { skills, copies, sessions, sessionId, source, home: home!, send, given, create };
});

it.effect("a linked computer gives the same versions, and gets only what changed", () =>
  Effect.gen(function* () {
    const { skills, source, home, send, given, create } = yield* setup;
    assert.isNull(yield* given(APP));
    yield* create("lint", "Lint it.");
    yield* create("ship", "Ship it.");
    assert.strictEqual(yield* send, 2);
    const both: ReadonlyArray<ReadonlyArray<unknown>> = [
      ["lint", 1, "Lint it."],
      ["ship", 1, "Ship it."],
    ];
    assert.deepEqual(yield* given(APP), both);
    assert.deepEqual(yield* given(API), both);
    assert.isNull(yield* given("github.com/example/other"));
    assert.deepInclude((yield* source.origin).copy, { from: "Linux" });
    const { body } = yield* home.body;
    assert.strictEqual(
      body.split("About lint.").length,
      2,
      "a skill of both repositories is in it once",
    );

    const publish = (name: string, expectedHeadRev: number, text: string) =>
      skills.publish(
        { name, expectedHeadRev, changes: [{ path: "SKILL.md", text: skillMd(name, text).text }] },
        PERSON,
      );
    yield* publish("ship", 1, "Ship it slowly.");
    assert.strictEqual(yield* send, 1);
    assert.deepEqual(yield* given(APP), [both[0]!, ["ship", 2, "Ship it slowly."]]);

    yield* skills.setBinding(
      {
        name: "lint",
        target: { kind: "project", slug: "app" },
        mode: "off",
        pinnedRev: null,
        expectedRevision: null,
      },
      PERSON,
    );
    const { skill } = yield* skills.get("ship");
    yield* skills.retire({ name: "ship", expectedRevision: skill.revision }, PERSON);
    assert.strictEqual(yield* send, 0);
    assert.deepEqual(yield* given(APP), []);
    assert.deepEqual(yield* given(API), [both[0]!]);
  }).pipe(Effect.scoped),
);

it.effect("a picture arrives as it was, and a copy that does not name it is refused", () =>
  Effect.gen(function* () {
    const { skills, copies, sessionId, source, home, send, create } = yield* setup;
    yield* create("lint", "Lint it.");
    const picture = new Uint8Array([137, 80, 78, 71, 0, 255]);
    yield* skills.publish(
      { name: "lint", expectedHeadRev: 1, changes: [{ path: "logo.png", data: picture }] },
      PERSON,
    );
    const { body, blobs } = yield* home.body;
    const request = { kind: SKILLS_COPY, digest: copyDigest(body), from: FROM, body };
    const withoutPicture = blobs.filter((digest) => digest !== copyDigest(picture));
    assert.strictEqual(withoutPicture.length, blobs.length - 1);
    assert.deepInclude(
      yield* copies.offer({ ...request, blobs: withoutPicture }, sessionId).pipe(
        Effect.flatMap(() =>
          Effect.forEach(withoutPicture, (digest) =>
            Effect.flatMap(home.blob(digest), (bytes) =>
              copies.keepBlob(digest, bytes!, sessionId),
            ),
          ),
        ),
        Effect.andThen(copies.offer({ ...request, blobs: withoutPicture }, sessionId)),
        Effect.flip,
      ),
      { reason: "unknown_kind" },
    );

    yield* send;
    const lint = (yield* source.forRepository(APP))!.skills.find(({ name }) => name === "lint")!;
    const logo = (yield* source.files(lint)).find(({ path }) => path === "logo.png")!;
    assert.deepEqual(yield* source.fileContent(logo.binary!.digest), picture);
  }).pipe(Effect.scoped),
);

it.effect("a copy with a broken skill is refused, and the one in use stays whole", () =>
  Effect.gen(function* () {
    const { copies, sessions, sessionId, home, source, send, given, create } = yield* setup;
    yield* create("lint", "Lint it.");
    yield* send;
    const good = yield* home.body;

    const wrong = yield* encodeSkillFiles([skillMd("lint", "Something else."), script]);
    const [blob] = good.blobs;
    const body = good.body.replaceAll(blob!, copyDigest(wrong));
    const offer = (blobs: ReadonlyArray<string>) =>
      copies.offer(
        { kind: SKILLS_COPY, digest: copyDigest(body), from: FROM, body, blobs },
        sessionId,
      );
    // Files it does not list would be cleared away under it.
    assert.deepInclude(yield* offer([]).pipe(Effect.flip), { reason: "unknown_kind" });
    assert.deepInclude(yield* offer([copyDigest(wrong)]), { status: "missing" });
    yield* copies.keepBlob(copyDigest(wrong), wrong, sessionId);
    assert.deepInclude(yield* offer([copyDigest(wrong)]).pipe(Effect.flip), {
      reason: "unknown_kind",
    });
    assert.deepEqual(yield* given(APP), [["lint", 1, "Lint it."]]);

    yield* sessions.revoke(sessionId);
    assert.isNull(yield* given(APP));
    assert.isNull((yield* source.origin).copy);
  }).pipe(Effect.scoped),
);

it.effect(
  "a skill that this computer's rules would refuse arrives, but no file leaves its folder",
  () =>
    Effect.gen(function* () {
      const { copies, sessionId, home, send, given, create } = yield* setup;
      yield* create("lint", "Lint it.");
      yield* send;
      const good = yield* home.body;
      const { digest } = yield* home.body.pipe(
        Effect.map(({ body }) => ({ digest: /"digest":"([0-9a-f]{64})"/.exec(body)![1]! })),
      );
      const offerFiles = Effect.fnUntraced(function* (files: ReadonlyArray<MoorageSkillFile>) {
        const bytes = yield* encodeSkillFiles(files);
        const published = computeBundleDigest(files);
        const body = good.body
          .replaceAll(good.blobs[0]!, copyDigest(bytes))
          .replaceAll(digest, published);
        const request = {
          kind: SKILLS_COPY,
          digest: copyDigest(body),
          from: FROM,
          body,
          blobs: [copyDigest(bytes)],
        };
        yield* copies.offer(request, sessionId);
        yield* copies.keepBlob(copyDigest(bytes), bytes, sessionId);
        return yield* copies.offer(request, sessionId);
      });

      // As from a home whose rules allow what this one's do not yet.
      const newer = [skillMd("lint", "Lint it well."), { ...script, path: ".later/run.sh" }];
      assert.deepEqual(yield* offerFiles(newer), { status: "current" });
      assert.deepEqual(yield* given(APP), [["lint", 1, "Lint it well."]]);

      const leaving = [skillMd("lint", "Lint it."), { ...script, path: "../../outside.sh" }];
      assert.deepInclude(yield* offerFiles(leaving).pipe(Effect.flip), { reason: "unknown_kind" });
      assert.deepEqual(yield* given(APP), [["lint", 1, "Lint it well."]]);
    }).pipe(Effect.scoped),
);
