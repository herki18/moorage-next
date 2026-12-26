// oxlint-disable effecttsgo/node-builtin-import -- shared with an isolated CLI worker; each step has to be on the disk before the next.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * What is being removed, written down before the folder gets another name. The name says how far it
 * is, and changes in one step: `aside` can still be given back, `deleting` is decided.
 */
export interface Removal {
  readonly id: string;
  readonly folder: string;
  readonly aside: string;
  readonly deleting: string;
  /** Tells whether its disk is there, and not only the empty place for it. */
  readonly parentInode: string;
  /** Where Git keeps what it knows of a linked worktree. */
  readonly admin: string | null;
  readonly server: ProcessMark;
  /** Set where the folder was deleted while the repository wasn't there to be told. */
  readonly isDecided?: boolean;
}
/** A process, also after its number was given to another one. */
interface ProcessMark {
  readonly pid: number;
  readonly started: string;
}

export type Settled =
  /** It has its name back, or is gone with everything that belonged to it. */
  | "done"
  /** Decided, and not finished: what is left has to be deleted. */
  | "deleting"
  /** Something else has its name. */
  | "taken"
  /** Its disk isn't there, or another server is at it. */
  | "later";

const LOCK = "Moorage Next is removing this worktree";
const NAME_BYTES = 255;
/** What both endings need, and the one the deleting itself adds. */
const ENDING_BYTES = 2 * ".removing-123456".length;
const ID = /^[0-9a-f]{6}$/;
/** What the deleting puts at the end: the longer one is for what is left when the disk is full. */
const REMOVING_ID = /^(?:[^/\\]{6}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;

const notesOf = (stateDir: string) => NodePath.join(stateDir, "moorage-removals");
const noteOf = (stateDir: string, id: string) => NodePath.join(notesOf(stateDir), `${id}.json`);
const workerOf = (stateDir: string, id: string) => NodePath.join(notesOf(stateDir), `${id}.worker`);
/**
 * Where the deleting writes down its own other name. The note says that already, so nothing here
 * reads it, and `clearNotes` takes one that was left.
 */
export const deletingMarkOf = (stateDir: string, id: string) =>
  NodePath.join(notesOf(stateDir), `${id}.mark.new`);

const codeOf = (cause: unknown) => (cause as NodeJS.ErrnoException).code;
const lookAt = (target: string) =>
  NodeFS.lstatSync(target, { bigint: true, throwIfNoEntry: false }) ?? null;
const readText = (file: string) => {
  try {
    return NodeFS.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

/** A name can otherwise change on the disk before the note about it is there. */
function keepNames(folder: string) {
  try {
    const descriptor = NodeFS.openSync(folder, "r");
    try {
      NodeFS.fsyncSync(descriptor);
    } finally {
      NodeFS.closeSync(descriptor);
    }
  } catch {
    // Not every system does this for folders.
  }
}
export function renameKept(from: string, to: string) {
  NodeFS.renameSync(from, to);
  keepNames(NodePath.dirname(to));
}
function writeKept(file: string, text: string, flag: "w" | "wx" = "w") {
  const descriptor = NodeFS.openSync(file, flag, 0o600);
  try {
    NodeFS.writeSync(descriptor, text);
    NodeFS.fsyncSync(descriptor);
  } finally {
    NodeFS.closeSync(descriptor);
  }
}

function markOf(pid: number): ProcessMark | null {
  try {
    process.kill(pid, 0);
  } catch (cause) {
    if (codeOf(cause) !== "EPERM") return null;
  }
  const stat = readText(`/proc/${pid}/stat`);
  const fields = stat?.slice(stat.lastIndexOf(")") + 2).split(" ");
  // One that has ended, and nobody asked how.
  if (fields?.[0] === "Z") return null;
  return { pid, started: fields?.[19] ?? "" };
}
const isRunning = ({ pid, started }: ProcessMark) => markOf(pid)?.started === started;
const isThisProcess = ({ pid }: ProcessMark) => pid === process.pid;

/** The longest beginning that leaves room for the endings, without half a character. */
function shorten(name: string) {
  let kept = "";
  for (const character of name) {
    if (Buffer.byteLength(kept + character) > NAME_BYTES - ENDING_BYTES) break;
    kept += character;
  }
  return kept;
}

/** Removals of this process that go on now. */
const active = new Set<string>();

/** Never read from a note: they always are beside the folder. */
function namesFor(folder: string, id: string) {
  const name = NodePath.join(NodePath.dirname(folder), shorten(NodePath.basename(folder)));
  return { aside: `${name}.removing-${id}`, deleting: `${name}.deleting-${id}` };
}

export function beginRemoval(stateDir: string, folder: string, admin: string | null) {
  const id = NodeCrypto.randomBytes(3).toString("hex");
  const removal: Removal = {
    id,
    folder,
    ...namesFor(folder, id),
    parentInode: String(NodeFS.statSync(NodePath.dirname(folder), { bigint: true }).ino),
    admin,
    server: markOf(process.pid) ?? { pid: process.pid, started: "" },
  };
  NodeFS.mkdirSync(notesOf(stateDir), { recursive: true, mode: 0o700 });
  active.add(id);
  writeNote(stateDir, removal);
  return removal;
}
function writeNote(stateDir: string, removal: Removal) {
  const note = noteOf(stateDir, removal.id);
  writeKept(`${note}.new`, JSON.stringify(removal));
  renameKept(`${note}.new`, note);
}

/** The deleting goes on after the start, so whoever needs the name doesn't wait for it. */
export const resumeRemoval = ({ id }: Removal) => void active.add(id);
/** Whether another server that runs is at it, as while one takes over from another. */
export const isOfAnother = ({ server }: Removal) => !isThisProcess(server) && isRunning(server);

const isPlace = (value: unknown): value is string =>
  typeof value === "string" && NodePath.isAbsolute(value) && NodePath.resolve(value) === value;
const isMark = (value: unknown): value is ProcessMark =>
  typeof value === "object" &&
  value !== null &&
  "pid" in value &&
  Number.isSafeInteger(value.pid) &&
  Number(value.pid) > 0 &&
  "started" in value &&
  typeof value.started === "string";

/** Null for a note this program didn't write like that, which then says nothing. */
function readNote(stateDir: string, id: string): Removal | null {
  let note: unknown;
  try {
    note = JSON.parse(NodeFS.readFileSync(noteOf(stateDir, id), "utf8"));
  } catch {
    return null;
  }
  if (!ID.test(id) || typeof note !== "object" || note === null) return null;
  const { folder, parentInode, admin, server, ...rest } = note as Partial<Record<string, unknown>>;
  if (rest["id"] !== id || !isPlace(folder) || folder === NodePath.dirname(folder)) return null;
  if (typeof parentInode !== "string" || !isMark(server)) return null;
  if (admin !== null && !isPlace(admin)) return null;
  const isDecided = rest["isDecided"] === true;
  return { id, folder, ...namesFor(folder, id), parentInode, admin, server, isDecided };
}
function readNotes(stateDir: string) {
  let names: string[];
  try {
    names = NodeFS.readdirSync(notesOf(stateDir));
  } catch {
    return [];
  }
  return (
    names
      .filter((name) => name.endsWith(".json"))
      .map((name) => ({ name, removal: readNote(stateDir, name.slice(0, -".json".length)) }))
      // One that ended meanwhile isn't damaged.
      .filter(
        ({ name, removal }) =>
          removal !== null || lookAt(noteOf(stateDir, name.slice(0, -".json".length))),
      )
  );
}
export const readRemovals = (stateDir: string): ReadonlyArray<Removal> =>
  readNotes(stateDir).flatMap(({ removal }) => removal ?? []);
/** They are kept: a folder can still have another name because of them. */
export const readDamagedNotes = (stateDir: string): ReadonlyArray<string> =>
  readNotes(stateDir).flatMap(({ name, removal }) =>
    removal === null ? [NodePath.join(notesOf(stateDir), name)] : [],
  );
/** Those that were cut off before they counted. Only for the start, before anything is written. */
export function clearNotes(stateDir: string) {
  try {
    for (const name of NodeFS.readdirSync(notesOf(stateDir)))
      if (name.endsWith(".new") || (name.endsWith(".worker") && !isNoted(stateDir, name)))
        NodeFS.rmSync(NodePath.join(notesOf(stateDir), name), { force: true });
  } catch (cause) {
    if (codeOf(cause) !== "ENOENT") throw cause;
  }
}
const isNoted = (stateDir: string, worker: string) =>
  lookAt(noteOf(stateDir, worker.slice(0, -".worker".length))) !== null;
export const isActive = ({ id }: Removal) => active.has(id);

/** Those that have another name and no removal that goes on, and what is left of them. */
export const readAsides = (stateDir: string) =>
  readRemovals(stateDir).flatMap((removal) => {
    if (isActive(removal)) return [];
    const { folder, aside } = removal;
    const [left] = leftToDelete(removal);
    if (left !== undefined) return [{ folder, now: left, isPartlyDeleted: true }];
    return lookAt(aside) === null ? [] : [{ folder, now: aside, isPartlyDeleted: false }];
  });

/** Whether a folder only has this name while it is removed. */
export const isAside = (removals: ReadonlyArray<Removal>, folder: string) =>
  removals.some((removal) => folder === removal.aside || isLeftOf(removal, folder));

const lockOf = (admin: string) => NodePath.join(admin, "locked");
export const reasonOf = (id: string) => `${LOCK} (${id})`;
/** Whether a removal holds what Git knows of a worktree, so that nobody else may clear it. */
export const isHeld = (admin: string) => readText(lockOf(admin))?.startsWith(LOCK) === true;
export const isHeldBy = (admin: string, id: string) => readText(lockOf(admin)) === reasonOf(id);

/** As `git worktree lock`, so no `git worktree prune` forgets it meanwhile. False if it is locked. */
export function holdWorktree({ admin, id }: Removal): boolean {
  if (admin === null) return true;
  const own = `${lockOf(admin)}.${id}`;
  writeKept(own, reasonOf(id));
  try {
    // Whole at once: an empty lock would be somebody's, and nobody would take it off.
    NodeFS.linkSync(own, lockOf(admin));
    keepNames(admin);
    return true;
  } catch (cause) {
    if (codeOf(cause) === "EEXIST" || lookAt(lockOf(admin)) !== null) return false;
    // Not every disk can give a file two names.
    writeKept(lockOf(admin), reasonOf(id), "wx");
    return true;
  } finally {
    NodeFS.rmSync(own, { force: true });
  }
}
function releaseWorktree({ admin, id }: Removal) {
  if (admin === null) return;
  NodeFS.rmSync(`${lockOf(admin)}.${id}`, { force: true });
  if (isHeldBy(admin, id)) NodeFS.rmSync(lockOf(admin), { force: true });
}
const recordsOf = (admin: string) => NodePath.dirname(NodePath.dirname(admin));
const recordAsideOf = (admin: string, id: string) =>
  NodePath.join(recordsOf(admin), `moorage-removed-${id}`);
/**
 * Only once it is decided: that what Git knows has this other name is what says so afterwards, when
 * nothing is left of the folder. One that is missing for another reason keeps its record.
 */
export function putRecordAside({ admin, id }: Removal) {
  if (admin !== null && isHeldBy(admin, id)) renameKept(admin, recordAsideOf(admin, id));
}
export function putRecordBack({ admin, id }: Removal) {
  if (admin !== null && lookAt(recordAsideOf(admin, id)) !== null)
    renameKept(recordAsideOf(admin, id), admin);
}
function forgetRecord({ admin, id }: Removal) {
  if (admin === null || lookAt(recordAsideOf(admin, id)) === null) return;
  NodeFS.rmSync(recordAsideOf(admin, id), { recursive: true, force: true, maxRetries: 3 });
  try {
    // As Git does with the last one.
    NodeFS.rmdirSync(NodePath.dirname(admin));
  } catch {
    // Others are in it.
  }
}

/** Under exactly its name, or the one that the deleting itself gives to a part. */
const isLeftOf = ({ deleting }: Removal, target: string) =>
  target === deleting ||
  (target.startsWith(`${deleting}.removing-`) &&
    REMOVING_ID.test(target.slice(`${deleting}.removing-`.length)));
/** Everything a deletion that was cut off can have left. */
export function leftToDelete(removal: Removal): ReadonlyArray<string> {
  const parent = NodePath.dirname(removal.deleting);
  try {
    return NodeFS.readdirSync(parent)
      .map((name) => NodePath.join(parent, name))
      .filter((target) => isLeftOf(removal, target));
  } catch (cause) {
    if (codeOf(cause) === "ENOENT") return [];
    throw cause;
  }
}

/** Written by the worker itself, before it changes anything. */
export const noteWorker = (stateDir: string, id: string) =>
  writeKept(workerOf(stateDir, id), JSON.stringify(markOf(process.pid)));

/** A worker can outlive the server that started it. True once it is gone. */
function endWorker(stateDir: string, id: string) {
  const text = readText(workerOf(stateDir, id));
  if (text === null) return true;
  let worker: unknown;
  try {
    worker = JSON.parse(text);
  } catch {
    // It ended while it wrote this, so it changed nothing.
    return true;
  }
  if (!isMark(worker) || isThisProcess(worker) || !isRunning(worker)) return true;
  // Without its start, the number alone doesn't tell that it is still the same one.
  if (worker.started !== "") process.kill(worker.pid, "SIGKILL");
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let tries = 0; tries < 250; tries += 1) {
    if (!isRunning(worker)) return true;
    Atomics.wait(wait, 0, 0, 20);
  }
  return false;
}

/**
 * Leaves nothing in between, wherever a removal ended: what wasn't decided gets its name back, and
 * what was decided is forgotten. It can be asked any number of times, never overwrites anything, and
 * leaves alone what it can't explain.
 */
export function settleRemoval(stateDir: string, removal: Removal): Settled {
  const { id, folder, aside, admin } = removal;
  /** Without its repository a lock would stay on for good. */
  const isRepositoryThere = admin === null || lookAt(recordsOf(admin)) !== null;
  if (isOfAnother(removal)) return "later";
  if (!endWorker(stateDir, id)) return "later";
  const done = (): Settled => {
    if (!isRepositoryThere) return "later";
    releaseWorktree(removal);
    NodeFS.rmSync(noteOf(stateDir, id), { force: true });
    NodeFS.rmSync(workerOf(stateDir, id), { force: true });
    keepNames(notesOf(stateDir));
    return "done";
  };
  const parent = lookAt(NodePath.dirname(folder));
  if (parent === null || String(parent.ino) !== removal.parentInode) return "later";
  if (leftToDelete(removal).length > 0) {
    putRecordAside(removal);
    if (!isRepositoryThere) writeNote(stateDir, { ...removal, isDecided: true });
    return "deleting";
  }
  if (lookAt(aside) !== null) {
    try {
      // Fails when anything is there, except for an empty folder, in which nothing is lost.
      renameKept(aside, folder);
    } catch {
      return "taken";
    }
    return done();
  }
  if (removal.isDecided === true) putRecordAside(removal);
  forgetRecord(removal);
  return done();
}

export const endRemoval = ({ id }: Removal) => active.delete(id);

/** For whoever needs a folder: gives its name back first. What stays under the other name is told. */
export function giveNameBack(stateDir: string, folder: string): Removal | null {
  for (const removal of readRemovals(stateDir)) {
    if (removal.folder !== folder || isActive(removal)) continue;
    const settled = settleRemoval(stateDir, removal);
    if (settled === "taken" || settled === "later") return removal;
  }
  return null;
}
