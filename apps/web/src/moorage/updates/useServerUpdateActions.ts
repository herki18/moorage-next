/* oxlint-disable t3code/no-untranslated-copy -- Moorage Next's own copy, English only */
import { useAtomValue } from "@effect/atom-react";
import { minuteTick } from "@t3tools/client-runtime/clock";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { ServerUpdateAction } from "@t3tools/client-runtime/moorage-server-update";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, sessionGrantsScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react";
import { useState, useSyncExternalStore } from "react";

import { canUpdateServer } from "~/components/ServerUpdateAction";
import { toastManager } from "~/components/ui/toast";
import { serverEnvironment } from "~/state/server";
import { environmentSession } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";

export function useMinuteMs(): number {
  const minute = useSyncExternalStore(
    minuteTick.subscribe,
    minuteTick.getSnapshot,
    minuteTick.getSnapshot,
  );
  return Date.parse(`${minute}:00Z`);
}

/** The update commands of one server. A failure is said in a toast; `busy` names the one that runs. */
export function useServerUpdateActions(environmentId: EnvironmentId) {
  const messages = useMessages();
  const quiet = { reportFailure: false } as const;
  const drain = useAtomCommand(serverEnvironment.startUpdateDrain, quiet);
  const cancel = useAtomCommand(serverEnvironment.cancelUpdateDrain, quiet);
  const install = useAtomCommand(serverEnvironment.installUpdateNow, quiet);
  const send = useAtomCommand(serverEnvironment.sendDuringUpdateDrain, quiet);
  const interrupt = useAtomCommand(threadEnvironment.interruptTurn, quiet);
  const [busy, setBusy] = useState<string | null>(null);
  const session = useAtomValue(environmentSession.sessionStateAtom(environmentId));

  const run = async (
    key: string,
    failed: string,
    command: () => Promise<AtomCommandResult<unknown, unknown>>,
  ) => {
    if (busy !== null) return;
    setBusy(key);
    const result = await command();
    setBusy(null);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    toastManager.add({
      type: "error",
      title: failed,
      description: thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? "Try again.",
    });
  };

  const target = { environmentId, input: {} };
  const commands: Record<ServerUpdateAction, () => Promise<void>> = {
    drain: () => run("drain", "Could not start finishing work", () => drain(target)),
    cancel: () => run("cancel", "Could not cancel the update", () => cancel(target)),
    install: () => run("install", "The update was not installed", () => install(target)),
  };
  return {
    busy,
    canUpdate: canUpdateServer(session),
    canSend:
      session._tag === "Success" &&
      session.value.authenticated &&
      sessionGrantsScope(session.value, AuthOrchestrationOperateScope),
    act: (action: ServerUpdateAction) => void commands[action](),
    sendNow: (threadId: ThreadId) =>
      void run(`send:${threadId}`, "Could not send the message", () =>
        send({ environmentId, input: { threadId } }),
      ),
    stop: (threadId: ThreadId, runId: RunId) =>
      void run(`stop:${runId}`, "Could not stop it", () =>
        interrupt({ environmentId, input: { threadId, runId } }),
      ),
  };
}
