import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as MoorageDatabase from "../MoorageDatabase.ts";
import { keepContent, layerPlatform } from "./artifacts.testkit.ts";
import * as ArtifactStore from "./ArtifactStore.ts";
import { foundIn, textOfPage, tidyText, withShown } from "./artifactText.ts";
import * as ArtifactTexts from "./ArtifactTexts.ts";

const layerTexts = ArtifactStore.layer.pipe(
  Layer.provideMerge(MoorageDatabase.layerMemory),
  Layer.provideMerge(layerPlatform),
);

const noteOf = (text: string) => ({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
});

const page = (body: string) =>
  `<!doctype html><html><head><title>T</title><style>p{color:red}</style></head><body>${body}</body></html>`;

it("reads a page as its reader does", () => {
  const html = page(
    `<h1>Share&nbsp;links</h1><!-- expire --><p>Links <b>exp</b>ire after\n 30 days &amp; stop.</p>
     <img alt="a > b" src="data:image/png;base64,${"A".repeat(50)}"><script>const a = "<p>hidden</p>";</script>
     <ul><li>3 < 4<li>last</ul><span>Cost</span><span>3 €</span>`,
  );
  assert.strictEqual(
    tidyText(textOfPage(html)),
    "Share links\nLinks expire after 30 days & stop.\n3 < 4\nlast\nCost 3 €",
  );
});

it("adds what a page's own script wrote, and nothing twice", () => {
  const written = "Costs\n3 euros a month.\nOnly on the second tab.";
  assert.strictEqual(withShown(written, "Costs 3 euros a month."), written);
  assert.strictEqual(
    withShown(written, "Costs 3 euros a month. 41 trips"),
    "Only on the second tab.\nCosts 3 euros a month. 41 trips",
  );
});

it("shows the line around the first place, and looks for one word when they stand apart", () => {
  const text = "Costs\nA link works for 30 days. Then the links expire.\nOld links expire too.";
  assert.deepStrictEqual(foundIn(text, "LINKS  expire"), {
    words: "links expire",
    before: "A link works for 30 days. Then the ",
    match: "links expire",
    after: ".",
    places: 2,
  });
  assert.strictEqual(foundIn(text, "days costs")?.words, "costs");
  assert.isNull(foundIn(text, "zebra"));
});

it.effect("finds the newest version by what it says, apart from what its title finds", () =>
  Effect.gen(function* () {
    const store = yield* ArtifactStore.ArtifactStore;
    const { nextUnread, read, readAll } = yield* ArtifactTexts.make;
    const draw = (key: string, title: string, body: string) =>
      keepContent(key, page(body), {
        name: `${title}.html`,
        mimeType: "text/html",
        draft: { kind: "page", title },
      });
    yield* draw("old", "Brief", "<p>Links expire after 30 days.</p>");
    const brief = yield* draw("new", "Brief", "<p>Links expire after 60 days.</p>");
    const named = yield* draw("named", "How links expire", "<p>By themselves: they expire.</p>");
    yield* draw("other", "Photos", "<p>Nothing of it.</p>");
    const find = (words: string, where: "title" | "text") =>
      Effect.map(store.list({ newest: true, words, in: where }), ({ artifacts }) =>
        artifacts.map(({ number, found }) => [number, found?.words]),
      );
    // Not read yet, only the title finds it.
    assert.deepStrictEqual(yield* find("expire", "text"), []);
    const { revision } = yield* store.list({});
    yield* readAll;
    yield* readAll;
    // Open searches are told once, and not when there was nothing to read.
    assert.strictEqual((yield* store.list({})).revision, revision + 1);
    assert.deepStrictEqual(yield* find("expire", "title"), [[named, "expire"]]);
    assert.deepStrictEqual(yield* find("expire", "text"), [[brief, "expire"]]);
    assert.deepStrictEqual(yield* find("30 days", "text"), []);
    // One word in the title and one in the text.
    assert.deepStrictEqual(yield* find("brief 60", "text"), [[brief, "60"]]);
    assert.isUndefined((yield* store.list({ words: "expire" })).artifacts[0]?.found);

    const note = yield* store.addNote(
      {
        kind: "note",
        title: "Ideas",
        madeBy: { type: "person" },
        madeAt: 0,
        thread: null,
        runId: null,
        messageId: null,
        attachmentId: null,
        projectId: null,
        repositoryKey: null,
      },
      noteOf("Blue"),
    );
    yield* readAll;
    assert.deepStrictEqual(yield* find("blue", "text"), [[note, "blue"]]);
    yield* store.update(note, 1, {
      note: noteOf("Red"),
    });
    // Changed again while it is read: the older words are not kept.
    const reading = yield* nextUnread;
    yield* store.update(note, 2, { note: noteOf("Red and green") });
    yield* read(reading!);
    assert.deepStrictEqual(yield* find("red", "text"), []);
    yield* readAll;
    assert.deepStrictEqual(yield* find("blue", "text"), []);
    assert.deepStrictEqual(yield* find("red", "text"), [[note, "red"]]);
  }).pipe(Effect.provide(layerTexts)),
);
