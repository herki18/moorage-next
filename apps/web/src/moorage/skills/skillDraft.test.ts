import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type MoorageSkillDetail,
  type MoorageSkillFile,
  type MoorageSkillPublishInput,
  MoorageSkillRevisionConflictError,
} from "@t3tools/contracts/moorageSkills";
import { describe, expect, it } from "vite-plus/test";

import { buildSkillZip, readSkillZip } from "./bundleHelpers";
import { skillContentOf } from "./skillContent";
import { SkillDraft, type SkillDraftDependencies, skillDraftOf } from "./skillDraft";
import { mergeSkillFiles, mergeText } from "./skillDraftMerge";

const ENVIRONMENT = EnvironmentId.make("env-test");
const NAME = "release-checklist";
const HEAD = `---\nname: ${NAME}\ndescription: Release checklist\n---\n`;

const skillMd = (body: string): MoorageSkillFile => ({
  path: "SKILL.md",
  text: `${HEAD}${body}`,
  executable: false,
});
const NOTES: MoorageSkillFile = { path: "references/notes.md", text: "Notes\n", executable: false };
const SCRIPT: MoorageSkillFile = {
  path: "scripts/check.sh",
  text: "#!/usr/bin/env bash\necho ok\n",
  executable: true,
};

const LOGO = "assets/logo.png";
const pictureBytes = (seed: number) => new Uint8Array([137, 80, 78, 71, 0, seed]);
/** A picture as the server hands it over: without its content, which this browser never had. */
const published = (seed: number, path = LOGO): MoorageSkillFile => {
  const { text, binary } = skillContentOf(path, pictureBytes(seed));
  return { path, text, executable: false, ...(binary ? { binary: { ...binary } } : {}) };
};

function detailOf(headRev: number, ...files: ReadonlyArray<MoorageSkillFile>): MoorageSkillDetail {
  const digest = "a".repeat(64);
  const actor = { type: "person", name: `Author of ${headRev}` } as const;
  const facts = {
    description: "Release checklist",
    fileCount: files.length,
    totalBytes: 1,
    hasScripts: false,
    createdAt: 1,
  };
  return {
    skill: {
      ...facts,
      name: NAME,
      scope: { kind: "shared" },
      headRev,
      headDigest: digest,
      revision: headRev,
      retiredAt: null,
      updatedAt: 1,
      bindings: [],
      pendingProposalCount: 0,
      notices: [],
      source: null,
    },
    revisions: [
      { ...facts, rev: headRev, digest, actor, note: "", reviewedAt: null, reviewedBy: null },
    ],
    headFiles: files,
    proposals: [],
  };
}

/** One browser's storage, shared by the tabs of a test; `room` counts characters. */
function browser(room = Infinity) {
  const kept = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return kept.size;
    },
    clear: () => kept.clear(),
    getItem: (key) => kept.get(key) ?? null,
    key: (index) => [...kept.keys()][index] ?? null,
    removeItem: (key) => void kept.delete(key),
    setItem: (key, value) => {
      if (value.length > room) throw new DOMException("full", "QuotaExceededError");
      kept.set(key, value);
    },
  };
  const open = (detail: MoorageSkillDetail, deps: SkillDraftDependencies = {}) =>
    new SkillDraft(ENVIRONMENT, detail, { storage, ...deps });
  return { open };
}

const bodyOf = (draft: SkillDraft, path = "SKILL.md") =>
  draft
    .read()
    .files.find((file) => file.path === path)
    ?.text.replace(HEAD, "");
const type = (draft: SkillDraft, body: string) => draft.updateFile("SKILL.md", `${HEAD}${body}`);

describe("mergeText", () => {
  it.each([
    ["changes apart from each other", "a\nb\nc\n", "A\nb\nc\n", "a\nb\nC\n", "A\nb\nC\n", false],
    ["the same change", "a\nb\n", "A\nb\n", "A\nb\n", "A\nb\n", false],
    ["the same line, and one apart", "a\nb\nc\n", "1\nb\nc\n", "2\nb\nC\n", "1\nb\nC\n", true],
    ["removed here, changed there", "a\nb\nc\n", "a\nc\n", "a\nB\nc\n", "a\nc\n", true],
    ["a last line without its end", "a\nb\nc", "a\nb\nc\nd", "A\nb\nc", "A\nb\nc\nd", false],
  ])("%s", (_name, base, mine, theirs, text, clashes) => {
    expect(mergeText(base, mine, theirs)).toEqual({ text, clashes });
  });
});

describe("files that are not text", () => {
  it("in a merge, one side's stands whole, and two new ones clash", () => {
    const [was, mine, theirs] = [published(1), published(2), published(3)];
    const merge = (my: MoorageSkillFile, their: MoorageSkillFile) =>
      mergeSkillFiles([was], [my], [their]);
    expect(merge(was, theirs)).toEqual({ files: [theirs], clashes: [] });
    expect(merge(mine, was)).toEqual({ files: [mine], clashes: [] });
    expect(merge(mine, theirs)).toEqual({ files: [mine], clashes: [LOGO] });
    expect(merge(mine, { path: LOGO, text: "now text\n", executable: false })).toEqual({
      files: [mine],
      clashes: [LOGO],
    });
  });

  it("are sent with their content after a rename, a merge and an undo", async () => {
    const sent: Array<MoorageSkillPublishInput> = [];
    const draft = browser().open(detailOf(1, skillMd("one\n"), published(1)), {
      publish: async (input) => {
        sent.push(input);
        return { problem: "not sent in this test" };
      },
    });
    draft.addFile("assets/new.png", skillContentOf("new.png", pictureBytes(7)), false);
    draft.renameFile("assets/new.png", "assets/icon.png");
    draft.deleteFile("assets/icon.png")();
    draft.renameFile(LOGO, "assets/old-logo.png");
    draft.follow(detailOf(2, skillMd("theirs\n"), published(1)));
    draft.combine();
    await draft.publish();
    expect(sent[0]?.changes).toEqual([
      { path: "assets/icon.png", data: pictureBytes(7), executable: false },
      { path: LOGO, delete: true },
      { path: "assets/old-logo.png", binary: published(1).binary, executable: false },
    ]);
  });

  it("that a reload lost are named, and nothing is published without them unseen", async () => {
    const { open } = browser();
    const detail = detailOf(1, skillMd("one\n"), published(1));
    const first = open(detail);
    type(first, "two\n");
    first.replaceFile(LOGO, skillContentOf(LOGO, pictureBytes(2)));
    first.addFile("assets/new.png", skillContentOf("new.png", pictureBytes(7)), false);
    expect(first.read()).toMatchObject({ publishable: true, unsent: [LOGO, "assets/new.png"] });
    first.store();

    const reopened = open(detail);
    expect(bodyOf(reopened)).toBe("two\n");
    expect(reopened.read()).toMatchObject({ lost: [LOGO, "assets/new.png"], publishable: false });
    expect(reopened.read().files).toContainEqual(published(1));
    // Only looking must not take the files from the tab that still has them.
    reopened.store();
    type(first, "three\n");
    first.store();
    expect(first.read().kept).toBe("yes");

    const again = open(detail);
    again.addFile("assets/new.png", skillContentOf("new.png", pictureBytes(7)), false);
    again.store();
    expect(open(detail).read().lost).toEqual([LOGO, "assets/new.png"]);
    expect(again.read()).toMatchObject({ lost: [LOGO], publishable: false });
    again.goOnWithoutLost();
    expect(again.read().publishable).toBe(true);
  });
});

describe("SkillDraft", () => {
  it("keeps what was typed while a publish was under way", async () => {
    const { open } = browser();
    const answer = Promise.withResolvers<void>();
    const draft = open(detailOf(1, skillMd("one\n")), {
      publish: async () => {
        await answer.promise;
        const { skill } = detailOf(2);
        return { value: { skill, files: [skillMd("two\n")], changed: true } };
      },
    });
    type(draft, "two\n");
    const publishing = draft.publish();
    type(draft, "two\nand more\n");
    answer.resolve();

    expect(await publishing).toEqual({ state: "published", rev: 2 });
    expect(bodyOf(draft)).toBe("two\nand more\n");
    expect(draft.read()).toMatchObject({ base: { rev: 2 }, dirty: true, publishable: true });
    draft.store();
    expect(bodyOf(open(detailOf(2, skillMd("two\n"))))).toBe("two\nand more\n");
  });

  it("asks nothing when the server only changed the line endings of what was sent", async () => {
    const answer = Promise.withResolvers<void>();
    const draft = browser().open(detailOf(1, skillMd("one\n")), {
      publish: async () => {
        await answer.promise;
        const { skill } = detailOf(2);
        return { value: { skill, files: [skillMd("two\nthree\n")], changed: true } };
      },
    });
    type(draft, "two\r\nthree\r\n");
    const publishing = draft.publish();
    type(draft, "two\r\nthree\r\nfour\r\n");
    answer.resolve();
    await publishing;
    expect(draft.read()).toMatchObject({ clashes: [], publishable: true });
    expect(bodyOf(draft)).toContain("four");
  });

  it("leaves another tab's draft alone when a tab without edits closes or follows", () => {
    const { open } = browser();
    const published = detailOf(1, skillMd("one\n"));
    const clean = open(published);
    const editing = open(published);
    type(editing, "an hour of work\n");
    editing.store();
    clean.store();
    expect(clean.read().kept).toBe("other-tab");
    clean.follow(detailOf(2, skillMd("one\n"), NOTES));
    clean.store();

    expect(bodyOf(open(published))).toBe("an hour of work\n");
  });

  it("does not write an older tab's text over a newer draft, and says so", () => {
    const { open } = browser();
    const published = detailOf(1, skillMd("one\n"));
    const older = open(published);
    type(older, "early edit\n");
    older.store();
    const newer = open(published);
    type(newer, "an hour of work\n");
    newer.store();
    type(older, "early edit, and more\n");
    older.store();

    expect(older.read().kept).toBe("other-tab");
    expect(newer.read().kept).toBe("yes");
    expect(bodyOf(open(published))).toBe("an hour of work\n");

    const undo = older.openOtherTabs();
    expect(bodyOf(older)).toBe("an hour of work\n");
    undo();
    older.store();
    expect(bodyOf(older)).toBe("early edit, and more\n");
    expect(bodyOf(open(published))).toBe("an hour of work\n");
    older.keepThisTabs();
    expect(bodyOf(open(published))).toBe("early edit, and more\n");
  });

  it("combines what both sides changed, and asks where they changed the same lines", async () => {
    const sent: Array<MoorageSkillPublishInput> = [];
    const { open } = browser();
    const published = detailOf(1, skillMd("one\n\ntwo\n\nthree\n"), NOTES);
    const draft = open(published, {
      publish: async (input) => {
        sent.push(input);
        return { problem: "not sent in this test" };
      },
    });
    type(draft, "one, mine\n\ntwo\n\nthree\n");
    const theirs = [
      skillMd("one, theirs\n\ntwo\n\nthree, theirs\n"),
      { ...NOTES, text: "Their notes\n" },
    ];
    draft.follow(detailOf(2, ...theirs));
    expect(draft.read()).toMatchObject({ publishable: false, other: { rev: 2 } });

    draft.combine();
    expect(draft.read()).toMatchObject({ clashes: ["SKILL.md"], publishable: false });
    expect(bodyOf(draft)).toBe("one, mine\n\ntwo\n\nthree, theirs\n");
    expect(bodyOf(draft, NOTES.path)).toBe("Their notes\n");
    expect(await draft.publish()).toEqual({ state: "changed-elsewhere" });
    draft.store();
    expect(open(detailOf(2, ...theirs)).read().clashes).toEqual(["SKILL.md"]);

    const undo = draft.choose("SKILL.md", "theirs");
    expect(draft.read()).toMatchObject({ dirty: false, clashes: [] });
    undo();
    draft.choose("SKILL.md", "mine");
    await draft.publish();
    expect(sent).toMatchObject([{ expectedHeadRev: 2, changes: [{ path: "SKILL.md" }] }]);
  });

  it("shows a newer version when the server refuses a publish because of it", async () => {
    const latest = detailOf(2, skillMd("theirs\n"));
    const draft = browser().open(detailOf(1, skillMd("one\n")), {
      publish: async () => ({
        problem: "Conflict",
        error: new MoorageSkillRevisionConflictError({
          skillName: NAME,
          expectedRevision: 1,
          actualRevision: 2,
        }),
      }),
      readDetail: async () => latest,
    });
    type(draft, "mine\n");
    expect(await draft.publish()).toEqual({ state: "changed-elsewhere" });
    expect(draft.read()).toMatchObject({ other: { rev: 2 }, dirty: true });
    expect(bodyOf(draft)).toBe("mine\n");
  });

  it("opens a stored draft over a newer version, with files added, renamed and removed", () => {
    const { open } = browser();
    const draft = open(detailOf(1, skillMd("one\n"), NOTES, SCRIPT));
    draft.addFile("references/new.md", { text: "New\n" }, false);
    draft.renameFile(SCRIPT.path, "scripts/verify.sh");
    draft.deleteFile(NOTES.path);
    draft.store();

    const reopened = open(detailOf(2, skillMd("theirs\n"), NOTES, SCRIPT));
    expect(reopened.read().other?.rev).toBe(2);
    reopened.combine();
    expect(reopened.read().clashes).toEqual([]);
    expect(reopened.read().files).toEqual([
      skillMd("theirs\n"),
      { path: "references/new.md", text: "New\n", executable: false },
      { ...SCRIPT, path: "scripts/verify.sh" },
    ]);
  });

  it("does not bring older text back when the browser has no room for the newer", () => {
    const { open } = browser(600);
    const published = detailOf(1, skillMd("one\n"));
    const draft = open(published);
    type(draft, "short\n");
    draft.store();
    expect(draft.read().kept).toBe("yes");
    type(draft, "long\n".repeat(200));
    draft.store();
    expect(draft.read().kept).toBe("no-room");
    expect(open(published).read().dirty).toBe(false);
  });

  it("puts back what was discarded, under what was typed since", () => {
    const draft = browser().open(detailOf(1, skillMd("one\n\ntwo\n"), NOTES));
    type(draft, "one, mine\n\ntwo\n");
    const undoDelete = draft.deleteFile(NOTES.path);
    undoDelete();
    expect(bodyOf(draft, NOTES.path)).toBe(NOTES.text);
    const undoDiscard = draft.discard();
    expect(draft.read().dirty).toBe(false);
    type(draft, "one\n\ntwo, later\n");
    undoDiscard();
    expect(bodyOf(draft)).toBe("one, mine\n\ntwo, later\n");
  });

  describe("Undo", () => {
    const from = detailOf(3, skillMd("one\n\ntwo\n"), NOTES);
    const theirs = detailOf(4, skillMd("one, theirs\n\ntwo\n"), NOTES);
    /** Publishes what it is sent as version `rev`. */
    const opened = (rev: number) => {
      const draft: SkillDraft = browser().open(from, {
        publish: async () => {
          const { skill } = detailOf(rev);
          return { value: { skill, files: draft.read().files, changed: true } };
        },
      });
      return draft;
    };

    it("of combining after a publish leaves the other person's change to be combined", async () => {
      const draft = opened(5);
      type(draft, "one\n\ntwo, mine\n");
      draft.follow(theirs);
      const undo = draft.combine();
      await draft.publish();
      undo();
      expect(bodyOf(draft)).toBe("one\n\ntwo, mine\n");
      expect(draft.read()).toMatchObject({
        base: { rev: 3 },
        other: { rev: 5 },
        publishable: false,
      });
      draft.combine();
      expect(bodyOf(draft)).toBe("one, theirs\n\ntwo, mine\n");
    });

    it("while a publish is under way does the same", async () => {
      const draft = opened(5);
      type(draft, "one\n\ntwo, mine\n");
      draft.follow(theirs);
      const undo = draft.combine();
      const { files } = draft.read();
      const publishing = draft.publish();
      undo();
      await publishing;
      draft.follow(detailOf(5, ...files));
      expect(draft.read()).toMatchObject({
        base: { rev: 3 },
        other: { rev: 5 },
        publishable: false,
      });
      expect(bodyOf(draft)).toBe("one\n\ntwo, mine\n");
    });

    it("of opening a suggestion after its publish does not revert it", async () => {
      const draft = opened(4);
      type(draft, "one, mine\n\ntwo\n");
      const undo = draft.open([skillMd("one\n\ntwo, suggested\n"), NOTES], {
        rev: 3,
        files: from.headFiles,
      });
      await draft.publish();
      undo();
      expect(draft.read()).toMatchObject({ other: { rev: 4 }, publishable: false });
      draft.combine();
      expect(bodyOf(draft)).toBe("one, mine\n\ntwo, suggested\n");
    });

    it("of a discard brings the text back beside a newer version of the same lines", () => {
      const draft = opened(5);
      type(draft, "one, mine\n\ntwo\n");
      const undo = draft.discard();
      draft.follow(theirs);
      expect(undo()).toBeNull();
      expect(bodyOf(draft)).toBe("one, mine\n\ntwo\n");
      expect(draft.read()).toMatchObject({ other: { rev: 4 }, publishable: false });
    });

    it("gives a way back to what was typed since in the same lines", () => {
      const draft = opened(4);
      type(draft, "one, mine\n\ntwo\n");
      const undo = draft.discard();
      type(draft, "one, later\n\ntwo\n");
      const back = undo();
      expect(bodyOf(draft)).toBe("one, mine\n\ntwo\n");
      back?.();
      expect(bodyOf(draft)).toBe("one, later\n\ntwo\n");
    });

    it("of deleting a file still works after a publish, and asks when someone changed it", async () => {
      const draft = opened(4);
      const undo = draft.deleteFile(NOTES.path);
      await draft.publish();
      undo();
      expect(bodyOf(draft, NOTES.path)).toBe(NOTES.text);
      expect(draft.read()).toMatchObject({ base: { rev: 4 }, clashes: [], publishable: true });

      const other = opened(5);
      const undoOther = other.deleteFile(NOTES.path);
      other.follow(detailOf(4, skillMd("one\n\ntwo\n"), { ...NOTES, text: "Their notes\n" }));
      other.combine();
      other.choose(NOTES.path, "theirs");
      undoOther();
      expect(other.read()).toMatchObject({ clashes: [NOTES.path], publishable: false });
    });

    it("still reaches the skill after it was closed and opened again", () => {
      const first = skillDraftOf(ENVIRONMENT, from);
      const close = first.subscribe(() => undefined);
      type(first, "one, mine\n\ntwo\n");
      const undo = first.discard();
      close();
      const again = skillDraftOf(ENVIRONMENT, from);
      undo();
      expect(bodyOf(again)).toBe("one, mine\n\ntwo\n");
    });
  });

  it("knows its own version when an answer was lost and more was typed", async () => {
    const answers: Array<MoorageSkillPublishInput> = [];
    const draft: SkillDraft = browser().open(detailOf(1, skillMd("one\n")), {
      publish: async (input) => {
        answers.push(input);
        if (answers.length === 1) return { problem: "Connection lost" };
        if (input.expectedHeadRev === 1)
          return {
            problem: "Conflict",
            error: new MoorageSkillRevisionConflictError({
              skillName: NAME,
              expectedRevision: 1,
              actualRevision: 2,
            }),
          };
        const { skill } = detailOf(3);
        return { value: { skill, files: draft.read().files, changed: true } };
      },
      readDetail: async () => detailOf(2, skillMd("first\n")),
    });
    type(draft, "first\n");
    expect(await draft.publish()).toMatchObject({ state: "failed" });
    type(draft, "first and more\n");
    expect(await draft.publish()).toEqual({ state: "published", rev: 3 });
    expect(draft.read()).toMatchObject({ dirty: false, other: null });
    expect(bodyOf(draft)).toBe("first and more\n");
  });
});

it("reads back the zip it exports, with what is executable", async () => {
  const zip = await buildSkillZip(NAME, [skillMd("one\n"), SCRIPT]);
  const files = await readSkillZip(new Blob([zip!]));
  const text = new TextDecoder();
  expect(files?.map((file) => ({ ...file, bytes: text.decode(file.bytes) }))).toEqual([
    { path: `${NAME}/SKILL.md`, bytes: skillMd("one\n").text, executable: false },
    { path: `${NAME}/scripts/check.sh`, bytes: SCRIPT.text, executable: true },
  ]);
  expect(await readSkillZip(new Blob(["not a zip"]))).toBeNull();
});
