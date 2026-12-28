// oxlint-disable effecttsgo/node-builtin-import -- runs inside the service launcher, which uses Node built-ins without Effect
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { PendingServiceUpdate } from "../cloud/serviceProtocol.ts";

/** Moorage Next's own databases, which sit beside T3 Code's: `moorage.sqlite`, `moorage-*.sqlite`. */
const COMPANION = /^moorage(?:-[\w-]+)?\.sqlite$/;

/** The launcher's function for T3 Code's database, which gets each of ours with an id of its own. */
type ForDatabase = (update: PendingServiceUpdate) => Promise<void>;

/**
 * The launcher saves, puts back and drops each with its functions for T3 Code's database, which
 * know about locks, other programs, cut-off copies and full disks. They take it for the database of
 * an update of its own, whose backup is `ID.moorage.sqlite` beside T3 Code's `ID`.
 */
const updateFor = (update: PendingServiceUpdate, name: string): PendingServiceUpdate => ({
  ...update,
  id: `${update.id}.${name}`,
  dbPath: NodePath.join(NodePath.dirname(update.dbPath), name),
});

/**
 * There once all are saved, and only then does a trial start. So with it nothing may be saved again,
 * as the trial has changed them, and without it any copy is unfinished or too old, and counts for
 * nothing. Releases before 29 December 2026 kept the copies themselves in this folder.
 */
const allSaved = (backupDir: string) => `${backupDir}.moorage`;

const entriesOf = (folder: string) =>
  NodeFSP.readdir(folder).catch((cause: unknown): ReadonlyArray<string> => {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw cause;
  });

const companionsIn = async (folder: string) =>
  (await entriesOf(folder)).filter((name) => COMPANION.test(name));

const savedNames = async (backupDir: string) => {
  const prefix = `${NodePath.basename(backupDir)}.`;
  return (await entriesOf(NodePath.dirname(backupDir)))
    .filter((entry) => entry.startsWith(prefix) && COMPANION.test(entry.slice(prefix.length)))
    .map((entry) => entry.slice(prefix.length));
};

const areAllSaved = async (backupDir: string) =>
  (await entriesOf(NodePath.dirname(backupDir))).includes(NodePath.basename(allSaved(backupDir)));

/** A newer release may change any of them, and the older one then refuses to open it. */
export async function saveCompanions(
  backupDir: string,
  update: PendingServiceUpdate,
  save: ForDatabase,
  syncDirectory: (directory: string) => Promise<void>,
): Promise<void> {
  if (await areAllSaved(backupDir)) return;
  for (const name of await savedNames(backupDir)) {
    await NodeFSP.rm(`${backupDir}.${name}`, { recursive: true, force: true });
  }
  for (const name of await companionsIn(NodePath.dirname(update.dbPath))) {
    await save(updateFor(update, name));
  }
  await NodeFSP.mkdir(allSaved(backupDir), { mode: 0o700 });
  await syncDirectory(NodePath.dirname(backupDir));
}

/** One that the newer release made is not among them and stays: the older one never opens it. */
export const savedCompanions = async (backupDir: string, update: PendingServiceUpdate) =>
  (await areAllSaved(backupDir))
    ? (await savedNames(backupDir)).map((name) => updateFor(update, name))
    : [];

export async function restoreCompanions(
  backupDir: string,
  update: PendingServiceUpdate,
  save: ForDatabase,
  restore: ForDatabase,
): Promise<void> {
  const former = allSaved(backupDir);
  for (const name of await companionsIn(former)) {
    await save({ ...updateFor(update, name), dbPath: NodePath.join(former, name) });
  }
  for (const companion of await savedCompanions(backupDir, update)) await restore(companion);
}

/** All backups of ours that belong to this one, by their ids. `allSaved` is first to go. */
export const companionBackupIds = async (backupDir: string) => [
  ...((await areAllSaved(backupDir)) ? [NodePath.basename(allSaved(backupDir))] : []),
  ...(await savedNames(backupDir)).map((name) => `${NodePath.basename(backupDir)}.${name}`),
];

/** Kept with T3 Code's backup after an undone update, so its cleanup of `.retained` removes both. */
export async function retainCompanions(backupDir: string): Promise<void> {
  for (const id of await companionBackupIds(backupDir).catch(() => [])) {
    const saved = NodePath.join(NodePath.dirname(backupDir), id);
    await NodeFSP.rename(saved, `${saved}.retained`).catch(() => undefined);
  }
}
