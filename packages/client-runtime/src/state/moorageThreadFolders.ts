import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { WorktreeSetupSnapshot } from "@t3tools/contracts/worktreeSetup";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

/** Each computer answers for its own threads' folders. */
export function createMoorageThreadFoldersEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    inspect: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-thread-folders:inspect",
      tag: WS_METHODS.moorageThreadFoldersInspect,
    }),
    startAnyway: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-thread-folders:start-anyway",
      tag: WS_METHODS.moorageThreadFoldersStartAnyway,
    }),
    /** Agents and people switch branches outside the app, so it asks again while it shows. */
    main: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:moorage-thread-folders:main",
      tag: WS_METHODS.moorageThreadFoldersMain,
      refreshIntervalMs: 30_000,
    }),
    putBack: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-thread-folders:put-back",
      tag: WS_METHODS.moorageThreadFoldersPutBack,
    }),
  };
}

/** Whether the setup script is what failed, so the agent can start without it. */
export const setupScriptFailed = (snapshot: WorktreeSetupSnapshot) =>
  snapshot.phase === "failed" &&
  snapshot.stages.some((stage) => stage.id === "setup-script" && stage.status === "failed");
