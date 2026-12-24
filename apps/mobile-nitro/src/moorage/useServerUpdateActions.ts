/* oxlint-disable t3code/no-untranslated-copy -- Moorage Next's own copy, English only */
import { minuteTick } from "@t3tools/client-runtime/clock";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { ServerUpdateAction } from "@t3tools/client-runtime/moorage-server-update";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useState, useSyncExternalStore } from "react";

import { m } from "../i18n/messages.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../state/server.ts";
import { threadEnvironment } from "../state/threads.ts";

export function useMinuteMs(): number {
  return Date.parse(`${useSyncExternalStore(minuteTick.subscribe, minuteTick.getSnapshot)}:00Z`);
}

/** The update commands of one server, with the one that runs and what the last one failed on. */
export function useServerUpdateActions(environmentId: EnvironmentId) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async (key: string, command: () => Promise<AtomCommandResult<unknown, unknown>>) => {
    if (busy !== null) return;
    setBusy(key);
    setError(null);
    const result = await command();
    setBusy(null);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setError(
      failure instanceof Error
        ? (errorDisplayMessage(failure, m) ?? failure.message)
        : "That did not work. Try again.",
    );
  };

  const target = { environmentId, input: {} };
  const commands: Record<ServerUpdateAction, () => Promise<void>> = {
    drain: () =>
      run("drain", () =>
        runAtomCommand(appAtomRegistry, serverEnvironment.startUpdateDrain, target),
      ),
    cancel: () =>
      run("cancel", () =>
        runAtomCommand(appAtomRegistry, serverEnvironment.cancelUpdateDrain, target),
      ),
    install: () =>
      run("install", () =>
        runAtomCommand(appAtomRegistry, serverEnvironment.installUpdateNow, target),
      ),
  };
  return {
    busy,
    error,
    canUpdate: useEnvironmentScope(environmentId, AuthEnvironmentMaintainScope),
    canSend: useEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
    act: (action: ServerUpdateAction) => void commands[action](),
    sendNow: (threadId: ThreadId) =>
      void run(`send:${threadId}`, () =>
        runAtomCommand(appAtomRegistry, serverEnvironment.sendDuringUpdateDrain, {
          environmentId,
          input: { threadId },
        }),
      ),
    stop: (threadId: ThreadId, runId: RunId) =>
      void run(`stop:${runId}`, () =>
        runAtomCommand(appAtomRegistry, threadEnvironment.interruptTurn, {
          environmentId,
          input: { threadId, runId },
        }),
      ),
  };
}
