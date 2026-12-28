// oxlint-disable effecttsgo/node-builtin-import -- runs inside the service launcher, which uses Node built-ins without Effect
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { PendingServiceUpdate } from "../cloud/serviceProtocol.ts";

/** Moorage Next's own databases, which sit beside T3 Code's: `moorage.sqlite`, `moorage-*.sqlite`. */
const COMPANION = /^moorage(?:-[\w-]+)?\.sqlite$/;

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

const savedNames = async (backupDir: string) => {
  const prefix = `${NodePath.basename(backupDir)}.`;
  const entries = await NodeFSP.readdir(NodePath.dirname(backupDir)).catch((cause: unknown) => {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw cause;
  });
  return entries.flatMap((entry) => {
    const name = entry.startsWith(prefix) ? entry.slice(prefix.length) : "";
    return COMPANION.test(name) ? [name] : [];
  });
};

/** A newer release may change any of them, and the older one then refuses to open it. */
export const companionsToSave = async (update: PendingServiceUpdate) =>
  (await NodeFSP.readdir(NodePath.dirname(update.dbPath)))
    .filter((name) => COMPANION.test(name))
    .map((name) => updateFor(update, name));

/** One that the newer release made is not among them and stays: the older one never opens it. */
export const savedCompanions = async (backupDir: string, update: PendingServiceUpdate) =>
  (await savedNames(backupDir)).map((name) => updateFor(update, name));

export const savedCompanionIds = async (backupDir: string) =>
  (await savedNames(backupDir)).map((name) => `${NodePath.basename(backupDir)}.${name}`);

/** Kept with T3 Code's backup after an undone update, so its cleanup of `.retained` removes both. */
export async function retainCompanions(backupDir: string): Promise<void> {
  for (const name of await savedNames(backupDir).catch(() => [])) {
    const saved = `${backupDir}.${name}`;
    await NodeFSP.rename(saved, `${saved}.retained`).catch(() => undefined);
  }
}
