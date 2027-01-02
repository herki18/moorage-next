import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { canonicalJsonDigest } from "./canonicalDigest.ts";
import type { ProjectScript } from "./project.ts";
import type { T3ProjectFile } from "./t3ProjectFile.ts";

/**
 * Why a clone could not start or finish, for a plain message. Absent means another reason, whose
 * detail is still in the error text.
 */
export const CheckoutFailure = Schema.Literals([
  "no-access",
  "unreachable",
  "no-space",
  "destination-taken",
  /** The destination already holds a checkout of the same repository. */
  "existing-checkout",
]);
export type CheckoutFailure = typeof CheckoutFailure.Type;

export const CHECKOUT_SETUP_COMMAND_MAX_LENGTH = 1000;
export const CHECKOUT_SETUP_OUTPUT_LINE_MAX_LENGTH = 400;
export const CHECKOUT_SETUP_OUTPUT_LINES = 8;

/** Setup run once in a new checkout, after its clone is done. */
export const CheckoutSetupSnapshot = Schema.Struct({
  phase: Schema.Literals(["running", "done", "failed", "cancelled"]),
  command: Schema.String.check(Schema.isMaxLength(CHECKOUT_SETUP_COMMAND_MAX_LENGTH)),
  /** The last lines it printed. */
  output: Schema.Array(
    Schema.String.check(Schema.isMaxLength(CHECKOUT_SETUP_OUTPUT_LINE_MAX_LENGTH)),
  ).check(Schema.isMaxLength(CHECKOUT_SETUP_OUTPUT_LINES)),
  exitCode: Schema.NullOr(Schema.Int),
  /** Why it could not run at all. */
  error: Schema.NullOr(Schema.String.check(Schema.isMaxLength(CHECKOUT_SETUP_COMMAND_MAX_LENGTH))),
});
export type CheckoutSetupSnapshot = typeof CheckoutSetupSnapshot.Type;

/**
 * Asks for setup once the clone is done: the repository's own t3.json worktree setup script when
 * it has one, otherwise `command`.
 */
export const CheckoutSetupRequest = Schema.Struct({
  command: Schema.optionalKey(TrimmedNonEmptyString),
  /**
   * False leaves the checkout itself alone: a thread is about to start in a worktree of it, and
   * setup runs there. Either way the checkout's worktrees get `moorageWorktreeSetup`.
   */
  inCheckout: Schema.optionalKey(Schema.Boolean),
});
export type CheckoutSetupRequest = typeof CheckoutSetupRequest.Type;

/** How the id of a setup script from Moorage starts. Before 2027 it was the whole id. */
const MOORAGE_SETUP_SCRIPT_ID = "moorage-setup";

/**
 * A setup script whose id is made from what it runs, so one a person changed since is told apart
 * and, like the person's own scripts, never replaced.
 */
function moorageSetupScript(script: Omit<ProjectScript, "id">): ProjectScript {
  const { name, command, async = null } = script;
  // With these eight characters it stays below MAX_SCRIPT_ID_LENGTH, which a shortcut for it needs.
  const mark = canonicalJsonDigest([name, command, async]).slice(0, 8);
  return { ...script, id: `${MOORAGE_SETUP_SCRIPT_ID}-${mark}` };
}

const isMoorageSetup = ({ id }: ProjectScript) =>
  id === MOORAGE_SETUP_SCRIPT_ID || id.startsWith(`${MOORAGE_SETUP_SCRIPT_ID}-`);

/** Whether the folder has a setup from Moorage, changed by a person or not. */
export const hasMoorageSetup = (scripts: ReadonlyArray<ProjectScript>) =>
  scripts.some(isMoorageSetup);

/**
 * The setup a Project's checkout runs in each new worktree: the repository's own t3.json worktree
 * setup script, read from the checkout, when it has one, otherwise the Project's setup command.
 */
export function moorageWorktreeSetup(
  file: T3ProjectFile | null,
  command: string | null | undefined,
): ProjectScript | null {
  const own = file?.scripts?.find((script) => script.runOnWorktreeCreate === true);
  if (own)
    return moorageSetupScript({
      name: own.name,
      command: own.command,
      icon: own.icon ?? "configure",
      runOnWorktreeCreate: true,
      ...(own.async === undefined ? {} : { async: own.async }),
    });
  const trimmed = command?.trim();
  return trimmed
    ? moorageSetupScript({
        name: "Setup",
        command: trimmed,
        icon: "configure",
        runOnWorktreeCreate: true,
        // The first message waits for the folder to be ready, and a failure stops it there.
        async: false,
      })
    : null;
}

/**
 * `scripts` with `setup` in place of the one Moorage gave before, or without one when `setup` is
 * null. Null when that changes nothing, or the person has a worktree script of their own or changed
 * ours.
 */
export function withMoorageWorktreeSetup(
  scripts: ReadonlyArray<ProjectScript>,
  setup: ProjectScript | null,
): ReadonlyArray<ProjectScript> | null {
  const given = scripts.find(isMoorageSetup);
  const others = scripts.filter((script) => script !== given);
  if (given !== undefined) {
    const before = moorageSetupScript(given).id;
    // One from before ids said what was given is ours only while it runs what the Project says.
    const untouched =
      given.runOnWorktreeCreate &&
      (given.id === MOORAGE_SETUP_SCRIPT_ID ? before === setup?.id : given.id === before);
    if (!untouched || given.id === setup?.id) return null;
    if (setup === null) return others;
  }
  if (setup === null || others.some((script) => script.runOnWorktreeCreate)) return null;
  return [...others, setup];
}

/** Where a computer's Project code goes when its "Add project starts in" setting is empty. */
const DEFAULT_CODE_FOLDER = "~/code";

/**
 * A computer's code folder as written, from the two settings T3 Code keeps. With none chosen it is
 * where the computer's one folder for agents keeps projects (as `clonesSetting` in shared has it),
 * else `~/code`, never the bare home folder; `<host>/<owner>/<name>` folders go below either.
 */
export function codeFolderSetting(
  settings:
    | {
        readonly addProjectBaseDirectory: string;
        readonly ghqCloneLayout: boolean;
        readonly agentFolder?: string | undefined;
      }
    | null
    | undefined,
): { readonly folder: string; readonly hostFolders: boolean; readonly isDefault: boolean } {
  const written = settings?.addProjectBaseDirectory.trim() ?? "";
  const agentFolder = settings?.agentFolder?.trim().replace(/[\\/]+$/, "") ?? "";
  return written.length === 0
    ? {
        folder: agentFolder === "" ? DEFAULT_CODE_FOLDER : `${agentFolder}/projects`,
        hostFolders: true,
        isDefault: true,
      }
    : { folder: written, hostFolders: settings?.ghqCloneLayout === true, isDefault: false };
}

/**
 * The default has host folders, though the setting says false until somebody chooses. T3 Code's own
 * apps save only a folder, which must not turn them off.
 */
export function keepHostFolders<
  Patch extends { readonly addProjectBaseDirectory?: string; readonly ghqCloneLayout?: boolean },
>(current: Parameters<typeof codeFolderSetting>[0], patch: Patch) {
  return patch.addProjectBaseDirectory &&
    patch.ghqCloneLayout === undefined &&
    codeFolderSetting(current).isDefault
    ? { ...patch, ghqCloneLayout: true }
    : patch;
}

/**
 * The folders a Project's clone goes in below the code folder, from its repository's
 * `<host>/<owner>/<name>` path (`cloneUrlRepositoryPath`, which refuses `.`, `..` and empty
 * segments): all of it with host folders, else just its name. The apps and the server both put a
 * clone here. Null when the repository names no such path.
 */
export function codeFolderBelow(hostPath: string | null, hostFolders: boolean): string | null {
  if (hostPath === null) return null;
  return hostFolders ? hostPath : (hostPath.split("/").at(-1) ?? null);
}

/** Why a computer refuses a code folder, as `ServerSettingsError` operations. */
export const CODE_FOLDER_REFUSALS = [
  "code-folder-not-absolute",
  "code-folder-missing",
  "code-folder-not-folder",
  "code-folder-not-writable",
] as const;
export type CodeFolderRefusal = (typeof CODE_FOLDER_REFUSALS)[number];

export const isCodeFolderRefusal = (operation: string): operation is CodeFolderRefusal =>
  (CODE_FOLDER_REFUSALS as ReadonlyArray<string>).includes(operation);

/** The server's English; clients show their own translation of the same reasons. */
export function codeFolderRefusalMessage(refusal: CodeFolderRefusal, path: string): string {
  switch (refusal) {
    case "code-folder-not-absolute":
      return `The code folder must be a full path or start with ~/: ${path}`;
    case "code-folder-missing":
      return `The folder does not exist: ${path}`;
    case "code-folder-not-folder":
      return `That is a file, not a folder: ${path}`;
    case "code-folder-not-writable":
      return `This computer cannot write to the folder: ${path}`;
  }
}
