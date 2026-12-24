import { diffSkillFiles, skillFileChanges } from "@t3tools/client-runtime/moorage-skills";
import type { SkillFileDiff } from "@t3tools/client-runtime/moorage-skills";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  MOORAGE_SKILL_MAX_FILES,
  type MoorageSkillDetail,
  type MoorageSkillFile,
  type MoorageSkillPublishInput,
  type MoorageSkillPublishResult,
  MoorageSkillRevisionConflictError,
} from "@t3tools/contracts/moorageSkills";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import {
  normalizeSkillPath,
  normalizeSkillText,
  sortSkillFiles,
} from "@t3tools/shared/moorageSkillBundle";
import * as Schema from "effect/Schema";
import { msg, type Msg } from "gt-react";
import { useEffect, useState, useSyncExternalStore } from "react";

import { publishSkill, readSkillDetailOnce } from "./data";
import { mergeSkillFiles, sameSkillFile } from "./skillDraftMerge";

const STORE_PAUSE = 300;
const isConflict = Schema.is(MoorageSkillRevisionConflictError);

type Files = ReadonlyArray<MoorageSkillFile>;

interface SkillVersion {
  readonly rev: number;
  readonly files: Files;
}
interface PublishedVersion extends SkillVersion {
  readonly actor: MoorageWorkActor | null;
}

export interface SkillDraftState {
  /** The version the draft was made from. */
  readonly base: SkillVersion;
  readonly files: Files;
  readonly changes: ReadonlyArray<SkillFileDiff>;
  readonly dirty: boolean;
  readonly publishing: boolean;
  /** A newer version that is not in the draft yet. */
  readonly other: PublishedVersion | null;
  /** Files with lines that this draft and `base` both changed: a person has to choose. */
  readonly clashes: ReadonlyArray<string>;
  readonly publishable: boolean;
  /** Whether a reload brings the draft back; "other-tab" also where this one has no edits. */
  readonly kept: "yes" | "other-tab" | "no-room";
  /** Goes up when the text on screen has to give way to another one. */
  readonly replaced: number;
}

export type SkillPublishOutcome =
  | { readonly state: "published"; readonly rev: number }
  | { readonly state: "unchanged" }
  | { readonly state: "changed-elsewhere" }
  /** `error` is undefined when nothing was sent, and `problem` says why. */
  | { readonly state: "failed"; readonly error: unknown; readonly problem: string };

/** Puts back what an action took off the screen. Where that replaced text typed since, it answers with the way back. */
export type SkillUndo = () => SkillUndo | null;

export type SkillPathOutcome = { readonly path: string } | { readonly problem: string | Msg };

type Content = Pick<MoorageSkillFile, "text" | "executable"> | null;
interface StoredChange {
  readonly path: string;
  readonly was: Content;
  readonly now: Content;
}
interface StoredDraft {
  readonly version: 2;
  readonly rev: number;
  readonly changes: ReadonlyArray<StoredChange>;
  readonly clashes: ReadonlyArray<string>;
}

const StoredContent = Schema.NullOr(
  Schema.Struct({ text: Schema.String, executable: Schema.Boolean }),
);
const isStoredDraft = Schema.is(
  Schema.Struct({
    version: Schema.Literal(2),
    rev: Schema.Number,
    changes: Schema.Array(
      Schema.Struct({ path: Schema.String, was: StoredContent, now: StoredContent }),
    ),
    clashes: Schema.Array(Schema.String),
  }),
);

export interface SkillDraftDependencies {
  readonly storage?: Storage | null;
  readonly publish?: (
    input: MoorageSkillPublishInput,
  ) => Promise<
    | { readonly value: MoorageSkillPublishResult }
    | { readonly problem: string; readonly error?: unknown }
  >;
  readonly readDetail?: () => Promise<MoorageSkillDetail | null>;
}

function browserStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

const storeKeyOf = (environmentId: EnvironmentId, name: string) =>
  `moorage:skill-draft:${environmentId}:${name}`;

export function hasStoredSkillDraft(environmentId: EnvironmentId, name: string): boolean {
  try {
    return (browserStorage()?.getItem(storeKeyOf(environmentId, name)) ?? null) !== null;
  } catch {
    return false;
  }
}

function parseStored(raw: string | null): StoredDraft | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isStoredDraft(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const publishedOf = ({ skill, headFiles, revisions }: MoorageSkillDetail): PublishedVersion => ({
  rev: skill.headRev,
  files: sortSkillFiles(headFiles),
  actor: revisions.find(({ rev }) => rev === skill.headRev)?.actor ?? null,
});

const contentOf = (file: MoorageSkillFile | undefined): Content =>
  file === undefined ? null : { text: file.text, executable: file.executable };

function changesToStore(base: Files, files: Files): ReadonlyArray<StoredChange> {
  const was = new Map(base.map((file) => [file.path, file]));
  const now = new Map(files.map((file) => [file.path, file]));
  return diffSkillFiles(base, files).map(({ path }) => ({
    path,
    was: contentOf(was.get(path)),
    now: contentOf(now.get(path)),
  }));
}

/** `files` with one side of the stored changes put over them. */
function withStored(files: Files, changes: ReadonlyArray<StoredChange>, side: "was" | "now") {
  const byPath = new Map(files.map((file) => [file.path, file]));
  for (const change of changes) {
    const content = change[side];
    if (content === null) byPath.delete(change.path);
    else byPath.set(change.path, { path: change.path, ...content });
  }
  return sortSkillFiles([...byPath.values()]);
}

const fileAt = (files: Files, path: string) => files.find((file) => file.path === path);

const sameFiles = (left: Files, right: Files) => diffSkillFiles(left, right).length === 0;

/**
 * One skill while it is edited, outside the page so that it stays when the page closes. What
 * differs from its version is also kept in this browser, under one key that all tabs share: a tab
 * writes or removes only what it wrote or read there itself.
 */
export class SkillDraft {
  readonly #name: string;
  readonly #storeKey: string;
  readonly #storage: Storage | null;
  readonly #send: NonNullable<SkillDraftDependencies["publish"]>;
  readonly #readDetail: NonNullable<SkillDraftDependencies["readDetail"]>;
  readonly #listeners = new Set<() => void>();

  #latest: PublishedVersion;
  #base: SkillVersion;
  #files: Files;
  #other: PublishedVersion | null = null;
  #clashes: ReadonlyArray<string> = [];
  #publishing = false;
  /** Sent from this draft without an answer: a newer version with the files of one is its own. */
  #unanswered: ReadonlyArray<Files> = [];
  #kept: SkillDraftState["kept"] = "yes";
  #stored: string | null = null;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #replaced = 0;
  #state: SkillDraftState;

  constructor(
    environmentId: EnvironmentId,
    detail: MoorageSkillDetail,
    deps: SkillDraftDependencies = {},
  ) {
    const name = detail.skill.name;
    this.#name = name;
    this.#storeKey = storeKeyOf(environmentId, name);
    this.#storage = deps.storage === undefined ? browserStorage() : deps.storage;
    this.#send = deps.publish ?? publishSkill;
    this.#readDetail = deps.readDetail ?? (() => readSkillDetailOnce(environmentId, name));
    this.#latest = publishedOf(detail);
    this.#base = this.#latest;
    this.#files = this.#latest.files;
    this.#openStored();
    this.#state = this.#buildState();
  }

  readonly read = (): SkillDraftState => this.#state;

  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
      if (this.#listeners.size === 0) this.store();
    };
  };

  /** The skill as the server was read last. */
  follow(detail: MoorageSkillDetail): void {
    const published = publishedOf(detail);
    if (published.rev < this.#latest.rev) return;
    this.#latest = published;
    if (!this.#publishing) this.#meet();
  }

  updateFile(path: string, text: string): void {
    this.#edit(path, (file) => ({ ...file, text }));
  }

  setExecutable(path: string, executable: boolean): void {
    this.#edit(path, (file) => ({ ...file, executable }));
  }

  addFile(rawPath: string, text: string, executable: boolean): SkillPathOutcome {
    if (this.#files.length >= MOORAGE_SKILL_MAX_FILES)
      return { problem: msg("A skill can have at most 64 files.") };
    const checked = this.#freePath(rawPath, null);
    if ("problem" in checked) return checked;
    this.#files = sortSkillFiles([...this.#files, { path: checked.path, text, executable }]);
    this.#edited();
    return checked;
  }

  renameFile(from: string, rawPath: string): SkillPathOutcome {
    const checked = this.#freePath(rawPath, from);
    if ("problem" in checked) return checked;
    const { path } = checked;
    this.#files = sortSkillFiles(
      this.#files.map((file) => (file.path === from ? { ...file, path } : file)),
    );
    this.#edited();
    return checked;
  }

  deleteFile(path: string): SkillUndo {
    return this.#undoableFile(path, () => {
      if (path !== "SKILL.md") this.#setFile(path, undefined);
    });
  }

  /** Back to the newest version. */
  readonly discard = (): SkillUndo =>
    this.#undoable(() => this.#restart(this.#latest, this.#latest.files));

  /** Puts the newer version's changes under the ones made here. */
  readonly combine = (): SkillUndo =>
    this.#undoable(() => {
      const other = this.#other;
      if (other === null) return;
      const merged = mergeSkillFiles(this.#base.files, this.#files, other.files);
      this.#restart(other, merged.files, [...new Set([...this.#clashes, ...merged.clashes])]);
    });

  choose(path: string, side: "mine" | "theirs"): SkillUndo {
    return this.#undoableFile(path, () => {
      this.#clashes = this.#clashes.filter((clash) => clash !== path);
      if (side === "theirs") this.#setFile(path, fileAt(this.#base.files, path));
    });
  }

  /** Goes on with files made from another version, such as a suggestion's. */
  open(files: Files, base: SkillVersion): SkillUndo {
    return this.#undoable(() =>
      this.#restart({ rev: base.rev, files: sortSkillFiles(base.files) }, sortSkillFiles(files)),
    );
  }

  readonly openOtherTabs = (): SkillUndo => {
    const undo = this.#undoable(() => this.#openStored());
    return () => {
      // The stored draft is the other tab's again, so this one must not write over it.
      this.#stored = null;
      return undo();
    };
  };

  readonly keepThisTabs = (): void => {
    this.#stored = this.#readStored();
    this.store();
  };

  readonly publish = async (note?: string, onlyFor?: string): Promise<SkillPublishOutcome> => {
    if (this.#publishing) return { state: "unchanged" };
    if (this.#other !== null || this.#clashes.length > 0) return { state: "changed-elsewhere" };
    // As the server keeps it, or its answer would differ from what was sent on every line.
    this.#files = this.#files.map((file) => {
      const text = normalizeSkillText(file.path, file.text);
      return text === file.text ? file : { ...file, text };
    });
    const sent = this.#files;
    const from = this.#base;
    const changes = skillFileChanges(this.#base.files, sent);
    if (changes.length === 0) return { state: "unchanged" };

    this.#publishing = true;
    this.#unanswered = [...this.#unanswered, sent];
    this.#show();
    const trimmedNote = note?.trim();
    const result = await this.#send({
      name: this.#name,
      expectedHeadRev: from.rev,
      changes,
      ...(trimmedNote ? { note: trimmedNote } : {}),
      ...(onlyFor === undefined ? {} : { onlyFor }),
    });

    if ("value" in result) {
      this.#publishing = false;
      const { skill, files, changed } = result.value;
      const published = { rev: skill.headRev, files: sortSkillFiles(files), actor: null };
      if (published.rev > this.#latest.rev) this.#latest = published;
      // After an Undo in the meantime the draft is no longer made from what was sent.
      if (this.#base === from) this.#settle(published, sent);
      this.#meet();
      this.#edited();
      return changed ? { state: "published", rev: skill.headRev } : { state: "unchanged" };
    }

    if (isConflict(result.error)) {
      const now = await this.#readDetail();
      if (now !== null && now.skill.headRev >= this.#latest.rev) this.#latest = publishedOf(now);
    }
    this.#publishing = false;
    // An earlier publish got through and only its answer was lost.
    const got = this.#base === from ? this.#ownVersion() : undefined;
    this.#meet();
    this.#edited();
    if (this.#other !== null) return { state: "changed-elsewhere" };
    if (got !== undefined && sameFiles(got, sent))
      return { state: "published", rev: this.#base.rev };
    if (got !== undefined && sameFiles(this.#files, sent)) return this.publish(note, onlyFor);
    return { state: "failed", error: result.error, problem: result.problem };
  };

  /** Keeps the draft in this browser now instead of after a pause. */
  store(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const kept = this.#write();
    if (kept === this.#kept) return;
    this.#kept = kept;
    this.#show();
  }

  #edit(path: string, change: (file: MoorageSkillFile) => MoorageSkillFile): void {
    const file = this.#files.find((entry) => entry.path === path);
    if (file === undefined) return;
    const next = change(file);
    if (sameSkillFile(file, next)) return;
    this.#files = this.#files.map((entry) => (entry === file ? next : entry));
    this.#edited();
  }

  #freePath(rawPath: string, from: string | null): SkillPathOutcome {
    const path = normalizeSkillPath(rawPath);
    if (path === null || path === "SKILL.md" || from === "SKILL.md")
      return {
        problem: msg(
          "A file has a name that some computers do not accept, or that starts with a dot.",
        ),
      };
    const folded = path.toLowerCase();
    if (this.#files.some((file) => file.path !== from && file.path.toLowerCase() === folded))
      return { problem: msg`There already is a file named ${{ path }}.` };
    return { path };
  }

  #restart(base: SkillVersion, files: Files, clashes: ReadonlyArray<string> = []): void {
    this.#base = base;
    this.#files = files;
    this.#clashes = clashes;
    this.#other = null;
    this.#unanswered = [];
    if (!this.#publishing) this.#meet();
  }

  #setFile(path: string, file: MoorageSkillFile | undefined): void {
    const others = this.#files.filter((entry) => entry.path !== path);
    this.#files = file === undefined ? others : sortSkillFiles([...others, file]);
  }

  /** For what changes the whole draft: Undo brings it back on the version it was made from. */
  #undoable(change: () => void): SkillUndo {
    const before = { base: this.#base, files: this.#files, clashes: this.#clashes };
    change();
    const after = { base: this.#base, files: this.#files };
    this.#replaced += 1;
    this.#edited();
    return () => {
      const typedOver = this.#base === after.base ? after.files : this.#base.files;
      const merged = mergeSkillFiles(typedOver, before.files, this.#files);
      const back = this.#undoable(() => this.#restart(before.base, merged.files, before.clashes));
      return merged.clashes.length === 0 ? null : back;
    };
  }

  /** For what changes one file: Undo touches no other, and asks where the version has a newer one. */
  #undoableFile(path: string, change: () => void): SkillUndo {
    const before = {
      file: fileAt(this.#files, path),
      published: fileAt(this.#base.files, path),
      clashed: this.#clashes.includes(path),
    };
    change();
    const after = fileAt(this.#files, path);
    this.#replaced += 1;
    this.#edited();
    return () => {
      const typed = !sameSkillFile(fileAt(this.#files, path), after);
      const back = this.#undoableFile(path, () => {
        this.#setFile(path, before.file);
        const published = fileAt(this.#base.files, path);
        const newer = published !== undefined && !sameSkillFile(published, before.published);
        if ((before.clashed || newer) && !this.#clashes.includes(path))
          this.#clashes = [...this.#clashes, path];
      });
      return typed ? back : null;
    };
  }

  /** The files this draft sent that became the newest version, if they did. */
  #ownVersion(): Files | undefined {
    if (this.#latest.rev <= this.#base.rev) return undefined;
    return this.#unanswered.find((files) => sameFiles(files, this.#latest.files));
  }

  /** Brings the draft up to the newest version where nobody has to choose. */
  #meet(): void {
    const latest = this.#latest;
    if (latest.rev < this.#base.rev || latest.rev === this.#other?.rev) return;
    if (latest.rev === this.#base.rev) {
      if (latest === this.#base || sameFiles(latest.files, this.#base.files)) return;
      // The draft was opened over an older version than its own, read while offline.
      const changes = changesToStore(this.#base.files, this.#files);
      const changed = new Set(changes.map(({ path }) => path));
      this.#base = {
        rev: latest.rev,
        files: withStored(latest.files, changes, "was"),
      };
      this.#files = sortSkillFiles([
        ...this.#files.filter(({ path }) => changed.has(path)),
        ...latest.files.filter(({ path }) => !changed.has(path)),
      ]);
      this.#replaced += 1;
      this.#edited();
      return;
    }
    const own = this.#ownVersion();
    if (own !== undefined) this.#settle(latest, own);
    else if (sameFiles(this.#files, latest.files) || sameFiles(this.#files, this.#base.files)) {
      if (!sameFiles(this.#files, latest.files)) this.#replaced += 1;
      this.#base = latest;
      this.#files = latest.files;
      this.#other = null;
      this.#clashes = [];
    } else this.#other = latest;
    this.#edited();
  }

  /** The sent files became `published`; what was typed since is still a draft. */
  #settle(published: SkillVersion, sent: Files): void {
    const merged = mergeSkillFiles(sent, this.#files, published.files);
    if (!sameFiles(merged.files, this.#files)) this.#replaced += 1;
    this.#base = published;
    this.#files = merged.files;
    this.#clashes = merged.clashes;
    this.#other = null;
    this.#unanswered = [];
  }

  #edited(): void {
    this.#timer ??= setTimeout(() => this.store(), STORE_PAUSE);
    this.#show();
  }

  #readStored(): string | null {
    try {
      return this.#storage?.getItem(this.#storeKey) ?? null;
    } catch {
      return null;
    }
  }

  #openStored(): void {
    const raw = this.#readStored();
    const draft = parseStored(raw);
    this.#stored = raw;
    if (draft === null) return;
    const { files } = this.#latest;
    this.#restart(
      { rev: draft.rev, files: withStored(files, draft.changes, "was") },
      withStored(files, draft.changes, "now"),
      draft.clashes,
    );
  }

  #write(): SkillDraftState["kept"] {
    const changes = changesToStore(this.#base.files, this.#files);
    const now = this.#readStored();
    if (now !== null && now !== this.#stored && parseStored(now) !== null) return "other-tab";
    const clashes = this.#clashes;
    if (changes.length === 0 && clashes.length === 0) {
      this.#removeStored();
      return "yes";
    }
    const draft: StoredDraft = { version: 2, rev: this.#base.rev, changes, clashes };
    const next = JSON.stringify(draft);
    if (next === now) return "yes";
    try {
      if (this.#storage === null) return "no-room";
      this.#storage.setItem(this.#storeKey, next);
      this.#stored = next;
      return "yes";
    } catch {
      // Older text would come back after a reload as if it were the newest.
      this.#removeStored();
      return "no-room";
    }
  }

  #removeStored(): void {
    this.#stored = null;
    try {
      this.#storage?.removeItem(this.#storeKey);
    } catch {
      // Storage that can't be written can't be cleaned either.
    }
  }

  #buildState(): SkillDraftState {
    const changes = diffSkillFiles(this.#base.files, this.#files);
    const dirty = changes.length > 0;
    // Typed until it was the same as theirs: nothing is left to choose.
    this.#clashes = this.#clashes.filter((clash) => changes.some(({ path }) => path === clash));
    return {
      base: this.#base,
      files: this.#files,
      changes,
      dirty,
      publishing: this.#publishing,
      other: this.#other,
      clashes: this.#clashes,
      publishable: dirty && !this.#publishing && this.#other === null && this.#clashes.length === 0,
      kept: this.#kept,
      replaced: this.#replaced,
    };
  }

  #show(): void {
    this.#state = this.#buildState();
    for (const listener of this.#listeners) listener();
  }
}

/** Kept as long as the page: an Undo can still be on screen for a skill that was closed. */
const drafts = new Map<string, SkillDraft>();

globalThis.window?.addEventListener("pagehide", () => {
  for (const draft of drafts.values()) draft.store();
});
globalThis.window?.addEventListener("storage", ({ key }) => {
  if (key !== null) drafts.get(key)?.store();
});

export function skillDraftOf(environmentId: EnvironmentId, detail: MoorageSkillDetail): SkillDraft {
  const key = storeKeyOf(environmentId, detail.skill.name);
  const known = drafts.get(key);
  if (known) return known;
  const draft = new SkillDraft(environmentId, detail);
  drafts.set(key, draft);
  return draft;
}

/** One per skill and server: key its reader by both. */
export function useSkillDraft(environmentId: EnvironmentId, detail: MoorageSkillDetail) {
  const [draft] = useState(() => skillDraftOf(environmentId, detail));
  const state = useSyncExternalStore(draft.subscribe, draft.read);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the draft, which lives outside React, what the server holds now
  useEffect(() => draft.follow(detail), [draft, detail]);
  return { draft, state };
}
