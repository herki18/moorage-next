// oxlint-disable-next-line effecttsgo/node-builtin-import -- made right before a launch that is not an Effect.
import * as NodeFS from "node:fs";

/** One folder for the Rust builds of every project, as a computer can name it. */
export const RUST_FOLDER_VARIABLES = ["CARGO_TARGET_DIR", "CARGO_BUILD_TARGET_DIR"] as const;
/** Tells what was chosen for a thread's project to the launch of its agent. */
export const RUST_BUILDS_VARIABLE = "MOORAGE_RUST_BUILDS";

export const temporaryVariables = (platform: NodeJS.Platform): ReadonlyArray<string> =>
  platform === "win32" ? ["TEMP", "TMP", "TMPDIR"] : ["TMPDIR"];

/** What a thread's commands get for themselves when one process, never on Windows, serves several. */
export const isThreadFolderVariable = (name: string): boolean =>
  temporaryVariables("linux").includes(name);

interface AgentVariables {
  readonly platform: NodeJS.Platform;
  /** For agents that serve several threads, or don't say which one they serve. */
  readonly sharedTemporaryFolder: string | null;
  readonly rustBuilds: "worktree" | "computer";
}
let applied: AgentVariables | undefined;

/** Counts for every agent started after this. */
export function applyAgentVariables(next: AgentVariables | undefined): void {
  applied = next;
}

/**
 * What an agent that starts now must see differently from the server. Undefined values are to be
 * removed. What a provider's own settings or the thread's project say stays.
 */
export function agentFolderVariables(
  server: NodeJS.ProcessEnv,
  env: NodeJS.ProcessEnv,
): ReadonlyArray<readonly [name: string, value: string | undefined]> {
  if (applied === undefined) return [];
  const { platform, sharedTemporaryFolder: folder } = applied;
  const isInherited = (name: string) => env[name] === server[name];
  const temporary =
    folder === null ? [] : temporaryVariables(platform).filter((name) => isInherited(name));
  if (folder !== null && temporary.length > 0) {
    try {
      NodeFS.mkdirSync(folder, { mode: 0o700 });
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "EEXIST") temporary.length = 0;
    }
  }
  const keepsRustFolder = (env[RUST_BUILDS_VARIABLE] ?? applied.rustBuilds) === "computer";
  return [
    ...temporary.map((name) => [name, folder ?? undefined] as const),
    ...RUST_FOLDER_VARIABLES.filter(
      (name) => !keepsRustFolder && env[name] !== undefined && isInherited(name),
    ).map((name) => [name, undefined] as const),
  ];
}
