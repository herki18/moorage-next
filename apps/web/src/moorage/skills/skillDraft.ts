import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  MOORAGE_SKILL_MAX_FILES,
  type MoorageSkillDetail,
  type MoorageSkillFile,
  type MoorageSkillFileChange,
  type MoorageSkillPublishInput,
  type MoorageSkillPublishResult,
  MoorageSkillRevisionConflictError,
} from "@t3tools/contracts/moorageSkills";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import * as Schema from "effect/Schema";
import { useEffect, useState, useSyncExternalStore } from "react";

import { formatSkillError, publishSkill, readSkillDetailOnce } from "./data";

const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const isRevisionConflict = Schema.is(MoorageSkillRevisionConflictError);

const compareAscii = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

export function validateSkillFilePath(rawPath: string): string | null {
  const normalized = rawPath.normalize("NFC");
  if (
    normalized.length === 0 ||
    normalized.includes("\\") ||
    normalized.includes("\0") ||
    normalized.includes(":") ||
    normalized.startsWith("/") ||
    normalized.endsWith("/")
  ) {
    return null;
  }
  const segments = normalized.split("/");
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === "." ||
      segment === ".." ||
      segment.endsWith(".") ||
      segment.endsWith(" ") ||
      /[\u0000-\u001f\u007f]/.test(segment) ||
      WINDOWS_RESERVED_NAME.test(segment)
    ) {
      return null;
    }
  }
  if (normalized === "SKILL.md") return normalized;
  if (
    (normalized.startsWith("references/") || normalized.startsWith("scripts/")) &&
    segments.length >= 2
  ) {
    return normalized;
  }
  return null;
}

function sortSkillFiles(files: ReadonlyArray<MoorageSkillFile>): ReadonlyArray<MoorageSkillFile> {
  return files
    .map((file) => ({ path: file.path, text: file.text, executable: file.executable }))
    .toSorted((left, right) => compareAscii(left.path, right.path));
}

function sameFile(
  left: MoorageSkillFile | undefined,
  right: MoorageSkillFile | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return (
    left.path === right.path && left.text === right.text && left.executable === right.executable
  );
}

function sameSkillFiles(
  left: ReadonlyArray<MoorageSkillFile>,
  right: ReadonlyArray<MoorageSkillFile>,
): boolean {
  if (left.length !== right.length) return false;
  const sortedLeft = sortSkillFiles(left);
  const sortedRight = sortSkillFiles(right);
  return sortedLeft.every((file, index) => sameFile(file, sortedRight[index]));
}

export function computeBundleDiffChanges(
  baseFiles: ReadonlyArray<MoorageSkillFile>,
  workingFiles: ReadonlyArray<MoorageSkillFile>,
): ReadonlyArray<MoorageSkillFileChange> {
  const baseByPath = new Map(baseFiles.map((file) => [file.path, file]));
  const workingByPath = new Map(workingFiles.map((file) => [file.path, file]));
  const changes: Array<MoorageSkillFileChange> = [];

  for (const [path] of baseByPath) {
    if (path === "SKILL.md") continue;
    if (!workingByPath.has(path)) {
      changes.push({ path, delete: true });
    }
  }

  for (const file of sortSkillFiles(workingFiles)) {
    const previous = baseByPath.get(file.path);
    if (!sameFile(previous, file)) {
      changes.push({
        path: file.path,
        text: file.text,
        executable: file.executable,
      });
    }
  }

  return changes;
}

/**
 * 3-way file-level rebase against a newer published bundle.
 * Files touched on only one side are adopted cleanly; files changed differently on both sides
 * keep the user's local copy and are reported in `conflictedPaths`.
 */
export function rebaseSkillFiles(
  baseFiles: ReadonlyArray<MoorageSkillFile>,
  localFiles: ReadonlyArray<MoorageSkillFile>,
  remoteFiles: ReadonlyArray<MoorageSkillFile>,
): {
  readonly files: ReadonlyArray<MoorageSkillFile>;
  readonly conflictedPaths: ReadonlyArray<string>;
} {
  const baseByPath = new Map(baseFiles.map((file) => [file.path, file]));
  const localByPath = new Map(localFiles.map((file) => [file.path, file]));
  const remoteByPath = new Map(remoteFiles.map((file) => [file.path, file]));
  const allPaths = [
    ...new Set([...baseByPath.keys(), ...localByPath.keys(), ...remoteByPath.keys()]),
  ].toSorted(compareAscii);

  const merged: Array<MoorageSkillFile> = [];
  const conflictedPaths: Array<string> = [];

  for (const path of allPaths) {
    const base = baseByPath.get(path);
    const local = localByPath.get(path);
    const remote = remoteByPath.get(path);

    if (sameFile(local, remote)) {
      if (local !== undefined) merged.push(local);
      continue;
    }
    if (sameFile(local, base)) {
      if (remote !== undefined) merged.push(remote);
      continue;
    }
    if (sameFile(remote, base)) {
      if (local !== undefined) merged.push(local);
      continue;
    }
    conflictedPaths.push(path);
    if (local !== undefined) merged.push(local);
    else if (remote !== undefined && path === "SKILL.md") merged.push(remote);
  }

  return { files: sortSkillFiles(merged), conflictedPaths };
}

export interface SkillRemoteSnapshot {
  readonly revision: number;
  readonly headRev: number;
  readonly files: ReadonlyArray<MoorageSkillFile>;
  readonly actor: MoorageWorkActor | null;
  readonly note: string;
}

export interface SkillDraftState {
  readonly status: "clean" | "dirty" | "publishing" | "changed" | "error";
  readonly baseRevision: number;
  readonly baseHeadRev: number;
  readonly baseFiles: ReadonlyArray<MoorageSkillFile>;
  readonly files: ReadonlyArray<MoorageSkillFile>;
  readonly other: SkillRemoteSnapshot | null;
  readonly dirty: boolean;
  readonly changedPaths: ReadonlySet<string>;
  readonly addedPaths: ReadonlySet<string>;
  readonly deletedPaths: ReadonlySet<string>;
  readonly problem: string | null;
  readonly replaced: number;
}

interface StoredSkillDraft {
  readonly version: 1;
  readonly baseRevision: number;
  readonly baseHeadRev: number;
  readonly baseFiles: ReadonlyArray<MoorageSkillFile>;
  readonly files: ReadonlyArray<MoorageSkillFile>;
}

export interface SkillDraftDependencies {
  readonly storage?: Storage | null;
  readonly publish?: (
    input: MoorageSkillPublishInput,
  ) => Promise<
    | { readonly value: MoorageSkillPublishResult }
    | { readonly problem: string; readonly error?: unknown }
  >;
  readonly readDetail?: (
    environmentId: EnvironmentId,
    name: string,
  ) => Promise<MoorageSkillDetail | null>;
}

function skillDraftStorageKey(environmentId: EnvironmentId, skillName: string): string {
  return `moorage:skill-draft:${environmentId}:${skillName}`;
}

export function hasStoredSkillDraft(environmentId: EnvironmentId, skillName: string): boolean {
  try {
    return (
      globalThis.localStorage?.getItem(skillDraftStorageKey(environmentId, skillName)) !== null
    );
  } catch {
    return false;
  }
}

function remoteFromDetail(detail: MoorageSkillDetail): SkillRemoteSnapshot {
  const headRevision = detail.revisions.find((entry) => entry.rev === detail.skill.headRev);
  return {
    revision: detail.skill.revision,
    headRev: detail.skill.headRev,
    files: sortSkillFiles(detail.headFiles),
    actor: headRevision?.actor ?? null,
    note: headRevision?.note ?? "",
  };
}

function computePathSets(
  baseFiles: ReadonlyArray<MoorageSkillFile>,
  workingFiles: ReadonlyArray<MoorageSkillFile>,
) {
  const baseByPath = new Map(baseFiles.map((file) => [file.path, file]));
  const workingByPath = new Map(workingFiles.map((file) => [file.path, file]));
  const changedPaths = new Set<string>();
  const addedPaths = new Set<string>();
  const deletedPaths = new Set<string>();

  for (const [path] of baseByPath) {
    if (!workingByPath.has(path)) deletedPaths.add(path);
  }
  for (const file of workingFiles) {
    const previous = baseByPath.get(file.path);
    if (previous === undefined) addedPaths.add(file.path);
    else if (!sameFile(previous, file)) changedPaths.add(file.path);
  }
  return {
    changedPaths,
    addedPaths,
    deletedPaths,
    dirty: changedPaths.size > 0 || addedPaths.size > 0 || deletedPaths.size > 0,
  };
}

function isValidStoredFile(value: unknown): value is MoorageSkillFile {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.path === "string" &&
    typeof candidate.text === "string" &&
    typeof candidate.executable === "boolean"
  );
}

function parseStoredDraft(raw: string | null): StoredSkillDraft | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed.version !== 1 ||
      typeof parsed.baseRevision !== "number" ||
      typeof parsed.baseHeadRev !== "number" ||
      !Array.isArray(parsed.baseFiles) ||
      !Array.isArray(parsed.files)
    ) {
      return null;
    }
    if (!parsed.baseFiles.every(isValidStoredFile) || !parsed.files.every(isValidStoredFile)) {
      return null;
    }
    return {
      version: 1,
      baseRevision: parsed.baseRevision,
      baseHeadRev: parsed.baseHeadRev,
      baseFiles: sortSkillFiles(parsed.baseFiles),
      files: sortSkillFiles(parsed.files),
    };
  } catch {
    return null;
  }
}

export class SkillDraft {
  readonly #environmentId: EnvironmentId;
  readonly #skillName: string;
  readonly #storeKey: string;
  readonly #storage: Storage | null;
  readonly #publishFn: NonNullable<SkillDraftDependencies["publish"]>;
  readonly #readDetailFn: NonNullable<SkillDraftDependencies["readDetail"]>;
  readonly #listeners = new Set<() => void>();

  #baseRevision: number;
  #baseHeadRev: number;
  #baseFiles: ReadonlyArray<MoorageSkillFile>;
  #files: ReadonlyArray<MoorageSkillFile>;
  #other: SkillRemoteSnapshot | null = null;
  #publishing = false;
  #problem: string | null = null;
  #replaced = 0;
  #state: SkillDraftState;

  constructor(
    environmentId: EnvironmentId,
    detail: MoorageSkillDetail,
    deps: SkillDraftDependencies = {},
  ) {
    this.#environmentId = environmentId;
    this.#skillName = detail.skill.name;
    this.#storeKey = skillDraftStorageKey(environmentId, detail.skill.name);
    this.#storage = deps.storage === undefined ? (globalThis.localStorage ?? null) : deps.storage;
    this.#publishFn = deps.publish ?? publishSkill;
    this.#readDetailFn = deps.readDetail ?? readSkillDetailOnce;

    const remote = remoteFromDetail(detail);
    const stored = this.#readStored();
    if (stored !== null && !sameSkillFiles(stored.baseFiles, stored.files)) {
      this.#baseRevision = stored.baseRevision;
      this.#baseHeadRev = stored.baseHeadRev;
      this.#baseFiles = stored.baseFiles;
      this.#files = stored.files;
      if (remote.headRev > stored.baseHeadRev) {
        if (sameSkillFiles(stored.files, remote.files)) {
          this.#baseRevision = remote.revision;
          this.#baseHeadRev = remote.headRev;
          this.#baseFiles = remote.files;
          this.#files = remote.files;
          this.#removeStored();
        } else {
          this.#other = remote;
        }
      } else if (remote.headRev === stored.baseHeadRev && remote.revision > stored.baseRevision) {
        this.#baseRevision = remote.revision;
        this.store();
      }
    } else {
      if (stored !== null) this.#removeStored();
      this.#baseRevision = remote.revision;
      this.#baseHeadRev = remote.headRev;
      this.#baseFiles = remote.files;
      this.#files = remote.files;
    }
    this.#state = this.#buildState();
  }

  readonly read = (): SkillDraftState => this.#state;

  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    drafts.set(this.#storeKey, this);
    return () => {
      this.#listeners.delete(listener);
      if (this.#listeners.size > 0) return;
      if (this.#state.dirty) this.store();
      this.#letGo();
    };
  };

  follow(detail: MoorageSkillDetail): void {
    if (this.#publishing) return;
    const remote = remoteFromDetail(detail);
    const seenHead = this.#other?.headRev ?? this.#baseHeadRev;

    if (remote.headRev === seenHead) {
      if (this.#other !== null && remote.revision > this.#other.revision) {
        this.#other = { ...this.#other, revision: remote.revision };
        this.#emit();
      } else if (this.#other === null && remote.revision > this.#baseRevision) {
        this.#baseRevision = remote.revision;
        if (this.#state.dirty) this.store();
        this.#emit();
      }
      return;
    }

    if (remote.headRev < seenHead) return;

    if (!this.#state.dirty && this.#other === null) {
      const filesChanged = !sameSkillFiles(this.#files, remote.files);
      this.#baseRevision = remote.revision;
      this.#baseHeadRev = remote.headRev;
      this.#baseFiles = remote.files;
      this.#files = remote.files;
      this.#problem = null;
      if (filesChanged) this.#replaced += 1;
      this.#removeStored();
      this.#emit();
      return;
    }

    if (sameSkillFiles(this.#files, remote.files)) {
      this.#baseRevision = remote.revision;
      this.#baseHeadRev = remote.headRev;
      this.#baseFiles = remote.files;
      this.#files = remote.files;
      this.#other = null;
      this.#problem = null;
      this.#removeStored();
      this.#emit();
      return;
    }

    this.#other = remote;
    this.#problem = null;
    this.store();
    this.#emit();
  }

  updateFile(path: string, text: string): void {
    const existing = this.#files.find((file) => file.path === path);
    if (!existing || existing.text === text) return;
    this.#files = sortSkillFiles(
      this.#files.map((file) => (file.path === path ? { ...file, text } : file)),
    );
    this.#problem = null;
    this.#syncStorage();
    this.#emit();
  }

  setExecutable(path: string, executable: boolean): void {
    if (!path.startsWith("scripts/")) return;
    const existing = this.#files.find((file) => file.path === path);
    if (!existing || existing.executable === executable) return;
    this.#files = sortSkillFiles(
      this.#files.map((file) => (file.path === path ? { ...file, executable } : file)),
    );
    this.#problem = null;
    this.#syncStorage();
    this.#emit();
  }

  addFile(
    rawPath: string,
    text = "",
    executable = false,
  ):
    | { readonly ok: true; readonly path: string }
    | { readonly ok: false; readonly reason: string } {
    const path = validateSkillFilePath(rawPath);
    if (path === null || path === "SKILL.md") {
      return { ok: false, reason: "Path must be under references/ or scripts/." };
    }
    if (this.#files.length >= MOORAGE_SKILL_MAX_FILES) {
      return { ok: false, reason: `Maximum of ${MOORAGE_SKILL_MAX_FILES} files per skill.` };
    }
    const folded = path.toLowerCase();
    if (this.#files.some((file) => file.path.toLowerCase() === folded)) {
      return { ok: false, reason: `A file already exists at ${path}.` };
    }
    const isExecutable = path.startsWith("scripts/") ? executable : false;
    this.#files = sortSkillFiles([...this.#files, { path, text, executable: isExecutable }]);
    this.#problem = null;
    this.#syncStorage();
    this.#emit();
    return { ok: true, path };
  }

  deleteFile(
    path: string,
  ): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
    if (path === "SKILL.md") {
      return { ok: false, reason: "SKILL.md cannot be deleted." };
    }
    if (!this.#files.some((file) => file.path === path)) {
      return { ok: false, reason: "File not found." };
    }
    this.#files = this.#files.filter((file) => file.path !== path);
    this.#problem = null;
    this.#syncStorage();
    this.#emit();
    return { ok: true };
  }

  renameFile(
    oldPath: string,
    rawNewPath: string,
  ):
    | { readonly ok: true; readonly path: string }
    | { readonly ok: false; readonly reason: string } {
    if (oldPath === "SKILL.md") {
      return { ok: false, reason: "SKILL.md cannot be renamed." };
    }
    const newPath = validateSkillFilePath(rawNewPath);
    if (newPath === null || newPath === "SKILL.md") {
      return { ok: false, reason: "Path must be under references/ or scripts/." };
    }
    const existing = this.#files.find((file) => file.path === oldPath);
    if (!existing) {
      return { ok: false, reason: "File not found." };
    }
    if (oldPath === newPath) return { ok: true, path: newPath };
    const folded = newPath.toLowerCase();
    if (this.#files.some((file) => file.path !== oldPath && file.path.toLowerCase() === folded)) {
      return { ok: false, reason: `A file already exists at ${newPath}.` };
    }
    this.#files = sortSkillFiles(
      this.#files.map((file) =>
        file.path === oldPath
          ? {
              path: newPath,
              text: file.text,
              executable: newPath.startsWith("scripts/") ? file.executable : false,
            }
          : file,
      ),
    );
    this.#problem = null;
    this.#syncStorage();
    this.#emit();
    return { ok: true, path: newPath };
  }

  readonly discard = (): void => {
    const target = this.#other;
    if (target !== null) {
      this.#baseRevision = target.revision;
      this.#baseHeadRev = target.headRev;
      this.#baseFiles = target.files;
      this.#other = null;
    }
    this.#files = sortSkillFiles(this.#baseFiles);
    this.#problem = null;
    this.#replaced += 1;
    this.#removeStored();
    this.#emit();
  };

  readonly keepMine = (): void => {
    if (this.#other === null) return;
    this.#baseRevision = this.#other.revision;
    this.#baseHeadRev = this.#other.headRev;
    this.#baseFiles = this.#other.files;
    this.#other = null;
    this.#problem = null;
    this.#syncStorage();
    this.#emit();
  };

  readonly takeOther = (): void => {
    if (this.#other === null) return;
    this.#baseRevision = this.#other.revision;
    this.#baseHeadRev = this.#other.headRev;
    this.#baseFiles = this.#other.files;
    this.#files = sortSkillFiles(this.#other.files);
    this.#other = null;
    this.#problem = null;
    this.#replaced += 1;
    this.#removeStored();
    this.#emit();
  };

  readonly rebase = (): { readonly conflictedPaths: ReadonlyArray<string> } => {
    if (this.#other === null) return { conflictedPaths: [] };
    const merged = rebaseSkillFiles(this.#baseFiles, this.#files, this.#other.files);
    this.#baseRevision = this.#other.revision;
    this.#baseHeadRev = this.#other.headRev;
    this.#baseFiles = this.#other.files;
    this.#files = merged.files;
    this.#other = null;
    this.#problem = null;
    this.#replaced += 1;
    this.#syncStorage();
    this.#emit();
    return { conflictedPaths: merged.conflictedPaths };
  };

  readonly publish = async (
    note?: string,
  ): Promise<
    | { readonly ok: true; readonly changed: boolean; readonly detail?: MoorageSkillDetail }
    | { readonly ok: false; readonly problem: string; readonly conflict?: boolean }
  > => {
    if (this.#publishing) {
      return { ok: false, problem: "Publish is already in progress." };
    }
    if (this.#other !== null) {
      return {
        ok: false,
        conflict: true,
        problem: `v${this.#other.headRev} was published elsewhere. Resolve the conflict before publishing.`,
      };
    }
    const changes = computeBundleDiffChanges(this.#baseFiles, this.#files);
    if (changes.length === 0) {
      this.#removeStored();
      this.#problem = null;
      this.#emit();
      return { ok: true, changed: false };
    }

    this.#publishing = true;
    this.#problem = null;
    this.#emit();

    const trimmedNote = note?.trim();
    const sent = await this.#publishFn({
      name: this.#skillName,
      expectedRevision: this.#baseRevision,
      changes,
      ...(trimmedNote ? { note: trimmedNote } : {}),
    });

    if ("value" in sent) {
      const remote = remoteFromDetail(sent.value.detail);
      this.#publishing = false;
      this.#baseRevision = remote.revision;
      this.#baseHeadRev = remote.headRev;
      this.#baseFiles = remote.files;
      this.#files = remote.files;
      this.#other = null;
      this.#problem = null;
      this.#removeStored();
      this.#emit();
      return { ok: true, changed: sent.value.changed, detail: sent.value.detail };
    }

    if (isRevisionConflict(sent.error)) {
      const latest = await this.#readDetailFn(this.#environmentId, this.#skillName);
      this.#publishing = false;
      if (latest !== null) {
        const remote = remoteFromDetail(latest);
        if (remote.headRev > this.#baseHeadRev && !sameSkillFiles(this.#files, remote.files)) {
          this.#other = remote;
          this.#problem = null;
          this.store();
          this.#emit();
          return {
            ok: false,
            conflict: true,
            problem: `v${remote.headRev} was published elsewhere. Compare and resolve before publishing.`,
          };
        }
        if (remote.headRev === this.#baseHeadRev) {
          this.#baseRevision = remote.revision;
          this.store();
          this.#problem = "Metadata changed while saving. Click Publish again to retry.";
          this.#emit();
          return { ok: false, problem: this.#problem };
        }
      }
    }

    this.#publishing = false;
    const problem = formatSkillError(sent.error, sent.problem);
    this.#problem = problem;
    this.store();
    this.#emit();
    return { ok: false, problem };
  };

  store(): void {
    if (!this.#storage) return;
    if (sameSkillFiles(this.#baseFiles, this.#files) && this.#other === null) {
      this.#removeStored();
      return;
    }
    const payload: StoredSkillDraft = {
      version: 1,
      baseRevision: this.#baseRevision,
      baseHeadRev: this.#baseHeadRev,
      baseFiles: this.#baseFiles,
      files: this.#files,
    };
    try {
      this.#storage.setItem(this.#storeKey, JSON.stringify(payload));
    } catch {
      // Ignore storage quota errors; draft remains live in memory.
    }
  }

  #readStored(): StoredSkillDraft | null {
    if (!this.#storage) return null;
    try {
      return parseStoredDraft(this.#storage.getItem(this.#storeKey));
    } catch {
      return null;
    }
  }

  #removeStored(): void {
    try {
      this.#storage?.removeItem(this.#storeKey);
    } catch {
      // Ignore storage failures.
    }
  }

  #syncStorage(): void {
    if (sameSkillFiles(this.#baseFiles, this.#files) && this.#other === null) {
      this.#removeStored();
    } else {
      this.store();
    }
  }

  #buildState(): SkillDraftState {
    const sets = computePathSets(this.#baseFiles, this.#files);
    const status: SkillDraftState["status"] = this.#publishing
      ? "publishing"
      : this.#other !== null
        ? "changed"
        : this.#problem !== null
          ? "error"
          : sets.dirty
            ? "dirty"
            : "clean";
    return {
      status,
      baseRevision: this.#baseRevision,
      baseHeadRev: this.#baseHeadRev,
      baseFiles: this.#baseFiles,
      files: this.#files,
      other: this.#other,
      dirty: sets.dirty,
      changedPaths: sets.changedPaths,
      addedPaths: sets.addedPaths,
      deletedPaths: sets.deletedPaths,
      problem: this.#problem,
      replaced: this.#replaced,
    };
  }

  #emit(): void {
    this.#state = this.#buildState();
    for (const listener of this.#listeners) listener();
    this.#letGo();
  }

  #letGo(): void {
    if (this.#listeners.size === 0 && !this.#publishing && !this.#state.dirty && !this.#other) {
      drafts.delete(this.#storeKey);
    }
  }
}

const drafts = new Map<string, SkillDraft>();

globalThis.window?.addEventListener("pagehide", () => {
  for (const draft of drafts.values()) draft.store();
});

function draftOf(environmentId: EnvironmentId, detail: MoorageSkillDetail): SkillDraft {
  const key = skillDraftStorageKey(environmentId, detail.skill.name);
  const existing = drafts.get(key);
  if (existing) return existing;
  const created = new SkillDraft(environmentId, detail);
  drafts.set(key, created);
  return created;
}

export function useSkillDraft(environmentId: EnvironmentId, detail: MoorageSkillDetail) {
  const [draft] = useState(() => draftOf(environmentId, detail));
  const state = useSyncExternalStore(draft.subscribe, draft.read);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the external multi-file draft store synced with server updates
  useEffect(() => draft.follow(detail), [draft, detail]);
  return { draft, state };
}
