// oxlint-disable effecttsgo/node-builtin-import -- isolated CLI worker; no server runtime is loaded here.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import type * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { refuseMountPoints, removeWorktreeContents } from "../../vcs/worktreeContentsWorker.ts";
import {
  deletingMarkOf,
  leftToDelete,
  noteWorker,
  putRecordAside,
  putRecordBack,
  type Removal,
  renameKept,
} from "./removalNotes.ts";

// Electron's `node:fs` shows `.asar` files as folders on a disk of their own.
const fs =
  (process.getBuiltinModule("original-fs") as typeof NodeFS | undefined) ??
  process.getBuiltinModule("node:fs");

/** What the first line of a `CACHEDIR.TAG` says, with which Cargo and others mark their folders. */
const CACHE_TAG = "Signature: 8a477f597d28d172789f06886806bc55";
/** A disk of these kinds can share contents between files, which their sizes don't tell. */
const SHARING_FILE_SYSTEMS: ReadonlyArray<number> = [
  0x9123683e, 0x58465342, 0xca451a4e, 0x2fc12fc1,
];

/** Says which server made a folder for temporary files. It doesn't count as one of them. */
export const MARK = ".moorage-temporary";
/** What Git itself puts into a repository, and what says nothing once the clone is gone. */
export const GITS_OWN =
  /^(?:HEAD|ORIG_HEAD|FETCH_HEAD|AUTO_MERGE|COMMIT_EDITMSG|TAG_EDITMSG|SQUASH_MSG|config|description|index|packed-refs|shallow|gc\.(?:log|pid)|objects|refs|logs|branches|modules|worktrees|rr-cache|info|hooks|gitk\.cache|fsmonitor--daemon.*)$/;
/**
 * What changes without anything being lost with it: an index is written again by whoever looks, and
 * contents say nothing without a branch, a tag, a stash or a log that leads to them.
 */
const GITS_QUIET =
  /^(?:objects|index|ORIG_HEAD|FETCH_HEAD|AUTO_MERGE|COMMIT_EDITMSG|TAG_EDITMSG|SQUASH_MSG|branches|rr-cache|shallow|gc\.(?:log|pid)|gitk\.cache|fsmonitor--daemon.*)$/;
/** A worktree's own place in its repository has these for the repository. */
const LEADS_BACK = /^(?:gitdir|commondir|locked.*)$/;
/** Where Mercurial, Subversion, Jujutsu, Pijul, Darcs, Bazaar and Fossil keep theirs. */
const OTHER_REPOSITORIES: ReadonlyArray<string> = [
  ".hg",
  ".svn",
  ".jj",
  ".pijul",
  "_darcs",
  ".bzr",
  ".fslckout",
  "_fossil_",
];
const NAMES_KEPT = 200;

/** Names in it are relative to the folder, whose own is empty. */
export interface MeasureInput {
  readonly folder: string;
  /** Folders that are measured on their own. A repository in their place still counts. */
  readonly skip: ReadonlyArray<string>;
  /** Folders with a repository that was looked at by itself: the checkout and its submodules. */
  readonly known: ReadonlyArray<string>;
  /** Where Git keeps what it knows of a linked worktree, which goes with it. */
  readonly admin?: string | null;
}

interface Build {
  readonly folder: string;
  readonly bytes: number;
  readonly digest: string;
  /** The first repository in it. */
  readonly repository: string | null;
  /** Why it can't be removed whole. */
  readonly stays: "read-only" | "unclear" | null;
  /** Folders of the repositories around it, each inside the one before. */
  readonly within: ReadonlyArray<string>;
}

interface MeasuredFolder {
  readonly bytes: number;
  readonly shared: number;
  readonly files: number;
  readonly isUpTo: boolean;
  /** Folders with the mark of a program that makes them again. Whether Git has them isn't known. */
  readonly builds: ReadonlyArray<Build>;
  /** When anything in it changed last, by the clock of its disk. */
  readonly newest: number;
  /** Repositories and worktrees in it that aren't known, at any depth. */
  readonly repositories: ReadonlyArray<string>;
  readonly repositoryCount: number;
  /** Folders whose contents can't be removed, and everything that belongs to another user. */
  readonly readOnly: ReadonlyArray<string>;
  /** False when something in it could not be read, or is on another disk. */
  readonly isWhole: boolean;
  /** Changes with the name, size or time of anything outside builds. */
  readonly digest: string;
}

const hasCacheTag = (folder: string) => {
  try {
    const tag = NodePath.join(folder, "CACHEDIR.TAG");
    return fs.lstatSync(tag).isFile() && fs.readFileSync(tag, "utf8").startsWith(CACHE_TAG);
  } catch {
    return false;
  }
};

/** Only what the program that made it marked, or what can't be anything else. */
function isBuildFolder(folder: string, names: ReadonlyArray<string>): boolean {
  const has = (name: string) => names.includes(name);
  if (has("CACHEDIR.TAG")) return hasCacheTag(folder);
  const isBesideNet = (sibling: string) =>
    fs.existsSync(NodePath.join(folder, "..", sibling, "project.assets.json"));
  switch (NodePath.basename(folder)) {
    case "target":
      return has(".rustc_info.json");
    case "obj":
      return has("project.assets.json");
    case "bin":
      return (has("Debug") || has("Release")) && isBesideNet("obj");
    case "Library":
      // Unity makes it from the assets beside it.
      return has("ArtifactDB") && fs.existsSync(NodePath.join(folder, "..", "ProjectSettings"));
    default:
      return false;
  }
}

const stopsAt = (code: unknown) =>
  code === "ENOENT" || code === "EACCES" || code === "EPERM" || code === "ENOTDIR";

/** What the names in a folder say about a repository there. One without a `HEAD` can be repaired. */
function readRepository(names: ReadonlyArray<string>) {
  const isCheckout = names.includes(".git");
  const own = new Set(names.map((name) => name.toLowerCase()));
  return {
    isCheckout,
    isBare: own.has("objects") && own.has("refs"),
    isOther:
      OTHER_REPOSITORIES.some((name) => own.has(name)) ||
      names.some((name) => name !== ".git" && name.toLowerCase() === ".git"),
  };
}

interface Around {
  readonly build: { bytes: number; repository: string | null; stays: Build["stays"] } | null;
  readonly digest: NodeCrypto.Hash | null;
  readonly within: ReadonlyArray<string>;
  /** Git can't tell what another program keeps. */
  readonly isInOther: boolean;
  /** Which part of a repository's own files this is. Those of an unknown one are said already. */
  readonly gits: "none" | "top" | "inside" | "unknown";
}

/** Told by the server, whose tests run as another one. */
interface Computer {
  readonly platform: string;
  /** Absent on Windows, where the numbers of files say nothing. */
  readonly user?: number;
}

/** A commit on no branch, or a rebase, only shows there. */
function addRecord(digest: NodeCrypto.Hash, admin: string, inside = "") {
  for (const name of fs.readdirSync(NodePath.join(admin, inside)).sort()) {
    // Any name can be one of a branch.
    const isName = /^(?:refs|logs)/.test(inside);
    if (!isName && (GITS_QUIET.test(name) || LEADS_BACK.test(name))) continue;
    const child = NodePath.join(inside, name);
    const entry = fs.lstatSync(NodePath.join(admin, child));
    if (entry.isDirectory()) addRecord(digest, admin, child);
    else digest.update(JSON.stringify([child, entry.size, entry.mtimeMs, entry.ctimeMs]));
  }
}

/**
 * Looks at every name in a folder, whatever Git or a build says about it. Sizes are as the disk
 * counts them. Links are not followed, and neither are other disks.
 */
function measureFolder(
  { folder: root, skip, known, admin }: MeasureInput,
  { platform, user }: Computer,
) {
  const skipped = new Set(skip);
  const expected = new Set(known);
  const own = fs.lstatSync(root);
  const device = own.dev;
  /** Files with several names: how many of them are still missing here. */
  const several = new Map<number, { missing: number; readonly bytes: number }>();
  const builds: Build[] = [];
  const repositories: string[] = [];
  const readOnly: string[] = [];
  const digest = NodeCrypto.createHash("sha256");
  const sizeOf = ({ blocks, size }: NodeFS.Stats) => (blocks === undefined ? size : blocks * 512);
  let bytes = sizeOf(own);
  let files = 0;
  let newest = 0;
  let isWhole = true;
  /** Such as what a container or `sudo` left: nobody here knows what it is for. */
  const isForeign = ({ uid }: NodeFS.Stats) => user !== undefined && uid !== user;
  const refuse = (name: string, build: Around["build"]) => {
    if (readOnly.length < NAMES_KEPT) readOnly.push(name || ".");
    if (build !== null) build.stays ??= "read-only";
  };
  const miss = (cause: unknown, build: Around["build"]) => {
    if (!stopsAt((cause as NodeJS.ErrnoException).code)) throw cause;
    isWhole = false;
    if (build !== null) build.stays ??= "unclear";
  };
  const report = (name: string, build: Around["build"]) => {
    repositories.push(name || ".");
    if (build !== null) build.repository ??= name;
  };
  const visit = (folder: string, info: NodeFS.Stats, around: Around) => {
    const place = NodePath.join(root, folder);
    let names: string[];
    try {
      names = fs.readdirSync(place).sort();
    } catch (cause) {
      return miss(cause, around.build);
    }
    const { isCheckout, isBare, isOther } = readRepository(names);
    const isKnown = expected.has(folder);
    const isUnknown =
      isOther || (isCheckout && !isKnown) || (isBare && !isKnown && around.gits !== "top");
    if (isUnknown && around.gits !== "unknown") report(folder, around.build);
    const within = isCheckout ? [...around.within, folder] : around.within;
    const isInOther = around.isInOther || isOther;
    const own =
      around.build === null &&
      around.gits === "none" &&
      folder !== "" &&
      !isInOther &&
      isBuildFolder(place, names)
        ? {
            build: { bytes: 0, repository: null, stays: null } as NonNullable<Around["build"]>,
            digest: NodeCrypto.createHash("sha256"),
          }
        : null;
    const { build, digest: to } = own ?? around;
    if (own !== null && isUnknown) own.build.repository = folder;
    // Others can't be told from this on Windows, where the system refuses by itself.
    if (isForeign(info) || (platform !== "win32" && (info.mode & 0o300) !== 0o300))
      refuse(folder, build);
    for (const name of names) {
      const child = NodePath.join(folder, name);
      if (folder === "" && name === MARK) continue;
      const target = NodePath.join(root, child);
      let entry: NodeFS.Stats;
      try {
        entry = fs.lstatSync(target);
        if (skipped.has(child)) {
          if (!entry.isDirectory()) continue;
          const { isCheckout, isBare, isOther } = readRepository(fs.readdirSync(target));
          if (isCheckout || isBare || isOther) report(child, build);
          continue;
        }
      } catch (cause) {
        miss(cause, build);
        continue;
      }
      if (entry.dev !== device) {
        isWhole = false;
        if (build !== null) build.stays ??= "unclear";
        continue;
      }
      const isFolder = entry.isDirectory();
      if (!isFolder && isForeign(entry)) refuse(child, build);
      const into = around.gits === "top" && GITS_QUIET.test(name) ? null : to;
      newest = Math.max(newest, entry.mtimeMs, entry.ctimeMs);
      // The time of a folder changes with its contents, which are looked at themselves.
      into?.update(JSON.stringify([child, isFolder || [entry.size, entry.mtimeMs, entry.ctimeMs]]));
      const size = sizeOf(entry);
      if (!isFolder) files += 1;
      if (!isFolder && entry.nlink > 1) {
        const seen = several.get(entry.ino);
        if (seen !== undefined) {
          seen.missing -= 1;
          continue;
        }
        several.set(entry.ino, { missing: entry.nlink - 1, bytes: size });
      }
      bytes += size;
      if (build !== null) build.bytes += size;
      if (!isFolder) continue;
      const isDotGit = name === ".git";
      visit(child, entry, {
        build,
        digest: into,
        within,
        isInOther,
        gits:
          around.gits === "unknown" || (isUnknown && (isDotGit || isBare))
            ? "unknown"
            : isDotGit || (around.gits !== "none" && expected.has(child))
              ? "top"
              : around.gits === "none"
                ? "none"
                : "inside",
      });
    }
    if (own !== null)
      builds.push({
        folder,
        ...own.build,
        digest: own.digest.digest("hex"),
        within: around.within,
      });
  };
  visit("", own, { build: null, digest, within: [], isInOther: false, gits: "none" });
  if (admin) addRecord(digest, admin);
  let shared = 0;
  for (const { missing, bytes: size } of several.values()) if (missing > 0) shared += size;
  let isUpTo = platform === "darwin";
  try {
    isUpTo ||= SHARING_FILE_SYSTEMS.includes(fs.statfsSync(root).type);
  } catch {
    // Not every system tells.
  }
  return {
    bytes,
    shared,
    files,
    isUpTo,
    builds,
    newest: Math.max(newest, own.mtimeMs),
    repositories: repositories.slice(0, NAMES_KEPT),
    repositoryCount: repositories.length,
    readOnly,
    isWhole,
    digest: digest.digest("hex"),
  } satisfies MeasuredFolder;
}

/** Writes a line for each folder as soon as it is measured, or why it could not be. */
export function runMeasureWorker(input: string): void {
  const { folders, isUrgent, ...computer } = JSON.parse(input) as Computer & {
    folders: ReadonlyArray<MeasureInput>;
    isUrgent: boolean;
  };
  if (!isUrgent) {
    // Everything else on the computer goes first.
    try {
      NodeOS.setPriority(NodeOS.constants.priority.PRIORITY_LOW);
    } catch {
      // Some systems don't let a program change that.
    }
    if (computer.platform === "linux") {
      NodeChildProcess.spawnSync("ionice", ["-c", "3", "-p", String(process.pid)], {
        stdio: "ignore",
      });
    }
  }
  for (const one of folders) {
    let measured: MeasuredFolder | null = null;
    let problem = "";
    try {
      measured = measureFolder(one, computer);
    } catch (cause) {
      problem = String(cause);
    }
    // Synchronous, so that each line is out before the next folder.
    fs.writeSync(1, `${JSON.stringify({ folder: one.folder, measured, problem })}\n`);
  }
}

export interface RemoveInput extends Computer {
  /** `move` gives it another name, `delete` decides and deletes, `finish` deletes what is left. */
  readonly step: "move" | "delete" | "finish";
  readonly stateDir: string;
  readonly removal: Removal;
  readonly server: number;
  readonly known: ReadonlyArray<string>;
  /** What was agreed to. Null for a build, which only has to be one still. */
  readonly agreed: {
    readonly digest: string;
    /** Every build that was found, and null in place of the digest where it may have changed. */
    readonly builds: Readonly<Record<string, string | null>>;
  } | null;
}

/** Why a folder stays, or null when it may go. */
function findObstacle(input: RemoveInput, folder: string) {
  const { agreed, known, removal } = input;
  const { admin } = removal;
  // Another place shown in it can have the same disk, and would be emptied with it.
  refuseMountPoints(fs, folder);
  const seen = measureFolder({ folder, skip: [], known, admin }, input);
  if (seen.repositoryCount > 0)
    return { reason: "repository-inside", names: seen.repositories, count: seen.repositoryCount };
  if (!seen.isWhole) return { reason: "unclear" };
  if (seen.readOnly.length > 0) return { reason: "read-only", names: seen.readOnly };
  if (agreed === null) return null;
  const isSame =
    seen.digest === agreed.digest &&
    seen.builds.length === Object.keys(agreed.builds).length &&
    seen.builds.every(({ folder: build, digest }) =>
      agreed.builds[build] === null ? true : agreed.builds[build] === digest,
    );
  return isSame ? null : { reason: "changed" };
}

/** One without its server must not begin anything: the next one may already have cleared up. */
function requireServer({ server }: RemoveInput) {
  if (process.ppid !== server) throw new Error("the server that asked for this is gone");
  process.kill(server, 0);
}

function removeStep(input: RemoveInput): ReturnType<typeof findObstacle> {
  const { step, removal, agreed } = input;
  const { folder, aside, deleting } = removal;
  if (step === "finish") {
    for (const left of leftToDelete(removal))
      fs.rmSync(left, { recursive: true, force: true, maxRetries: 3 });
    if (leftToDelete(removal).length > 0) throw new Error(`'${deleting}' could not be deleted`);
    return null;
  }
  if (step === "move") {
    const isStill =
      fs.lstatSync(folder).isDirectory() &&
      fs.realpathSync.native(folder) === folder &&
      (agreed !== null || isBuildFolder(folder, fs.readdirSync(folder)));
    const obstacle = isStill ? findObstacle(input, folder) : { reason: "changed" };
    if (obstacle !== null) return obstacle;
    requireServer(input);
    renameKept(folder, aside);
    return null;
  }
  const obstacle = findObstacle(input, aside);
  if (obstacle !== null) return obstacle;
  requireServer(input);
  renameKept(aside, deleting);
  putRecordAside(removal);
  const mark = deletingMarkOf(input.stateDir, removal.id);
  try {
    removeWorktreeContents(deleting, mark, input.server);
  } catch (cause) {
    // It puts everything back where it can, and then nothing was deleted.
    const left = leftToDelete(removal);
    requireServer(input);
    if (left.length === 1 && left[0] === deleting) {
      putRecordBack(removal);
      renameKept(deleting, aside);
    }
    throw cause;
  } finally {
    fs.rmSync(mark, { force: true });
  }
  return null;
}

/**
 * The one gate every removal passes, and looks through twice: in its place, where nothing has to be
 * undone, and under another name, where nothing new gets into it.
 */
export function runRemoveWorker(text: string): void {
  const input = JSON.parse(text) as RemoveInput;
  requireServer(input);
  noteWorker(input.stateDir, input.removal.id);
  fs.writeSync(1, `${JSON.stringify(removeStep(input))}\n`);
}
