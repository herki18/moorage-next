/* oxlint-disable t3code/no-untranslated-copy -- Moorage Next's own copy, English only */
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { ServerUpdateAction } from "@t3tools/client-runtime/moorage-server-update";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react-native";
import { useState } from "react";

import { serverEnvironment } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";

/** The update commands of one server, with the one that runs and what the last one failed on. */
export function useServerUpdateActions(environmentId: EnvironmentId) {
  const messages = useMessages();
  const quiet = { reportFailure: false } as const;
  const drain = useAtomCommand(serverEnvironment.startUpdateDrain, quiet);
  const cancel = useAtomCommand(serverEnvironment.cancelUpdateDrain, quiet);
  const install = useAtomCommand(serverEnvironment.installUpdateNow, quiet);
  const send = useAtomCommand(serverEnvironment.sendDuringUpdateDrain, quiet);
  const interrupt = useAtomCommand(threadEnvironment.interruptTurn, quiet);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async (key: string, command: () => Promise<AtomCommandResult<unknown, unknown>>) => {
    if (busy !== null) return;
    setBusy(key);
    setError(null);
    const result = await command();
    setBusy(null);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    setError(
      thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
        "That did not work. Try again.",
    );
  };

  const target = { environmentId, input: {} };
  const commands: Record<ServerUpdateAction, () => Promise<void>> = {
    drain: () => run("drain", () => drain(target)),
    cancel: () => run("cancel", () => cancel(target)),
    install: () => run("install", () => install(target)),
  };
  return {
    busy,
    error,
    canUpdate: useEnvironmentScope(environmentId, AuthEnvironmentMaintainScope),
    canSend: useEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
    act: (action: ServerUpdateAction) => void commands[action](),
    sendNow: (threadId: ThreadId) =>
      void run(`send:${threadId}`, () => send({ environmentId, input: { threadId } })),
    stop: (threadId: ThreadId, runId: RunId) =>
      void run(`stop:${runId}`, () => interrupt({ environmentId, input: { threadId, runId } })),
  };
}
