import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isProviderNativeSubagentThread } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceConfig } from "@t3tools/contracts/providerInstance";
import {
  type AgentMemoryKill,
  type AgentMemoryRefusal,
  AgentScope,
} from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";

const OPENCODE_SERVICE = "opencode-service";

/** Providers that run several threads in one process, by the name their scope carries. */
const SHARED_PROCESS_DRIVERS: Readonly<Record<string, string>> = {
  codex: "codex",
  "cursor-sdk": "cursor",
  opencode: "opencode",
  [OPENCODE_SERVICE]: "opencode",
};

/** Whether an instance of OpenCode uses a service that others started, not a server of its own. */
const usesService = (instance: ProviderInstanceConfig | undefined) => {
  const config = instance?.config;
  const url =
    typeof config === "object" && config !== null && "serverUrl" in config && config.serverUrl;
  return typeof url === "string" && url.trim() !== "";
};

const gigabytes = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

interface Notice {
  readonly summary: string;
  readonly detail: string;
  readonly text: string;
}

const ADVICE_WINDOWS =
  'Windows refuses memory at the limit, so an "out of memory" or allocation error, a stack overflow or an exit code such as 0xC0000409 comes from this.';

function memoryKillNotice(
  kill: Pick<AgentMemoryKill, "count" | "reached" | "limitBytes">,
  otherThreads: boolean,
  platform: NodeJS.Platform,
): Notice {
  const many = kill.count > 1;
  const limit = kill.limitBytes === undefined ? "" : ` of ${gigabytes(kill.limitBytes)}`;
  const reason = {
    agent: `This agent and everything it starts reached their memory limit${limit}.`,
    "all-agents": `All agents of this server together reached their memory limit${limit}.`,
    computer: "The computer ran out of memory.",
  }[kill.reached];
  const what = many ? `${kill.count} processes` : "A command";
  const whose = otherThreads ? " started by this thread or by another one at work beside it" : "";
  const stop =
    platform === "win32"
      ? "failed because Windows refused more memory"
      : `${many ? "were" : "was"} stopped to free memory`;
  const detail = `${reason} ${what}${whose} ${stop}. The agent carries on.`;
  const sign =
    platform === "win32" ? ADVICE_WINDOWS : 'An exit code of 137 or "Killed" comes from this.';
  return {
    summary: many
      ? `${kill.count} processes were stopped for using too much memory`
      : "A command was stopped for using too much memory",
    detail,
    text: `${detail} ${sign} Running it again unchanged will most likely end the same way. If the task still needs it, use less memory, for example with fewer parallel jobs or smaller batches${kill.reached === "agent" ? "" : ", or wait until other agents are less busy"}. Mention the stop and the limit when you report back.`,
  };
}

function memoryRefusalNotice(refusal: AgentMemoryRefusal): Notice {
  const limit = refusal.limitBytes === undefined ? "" : ` of ${gigabytes(refusal.limitBytes)}`;
  const whose = refusal.reached === "agent" ? "this agent" : "all agents of this server together";
  const detail = `${refusal.program ?? "A program"} was refused more memory at the limit${limit} for ${whose}, and goes on.`;
  return {
    summary: "A program was refused more memory",
    detail,
    text: `${detail} What it was doing may have failed because of that, also where its output gives another reason. If so, use less memory, for example with fewer parallel jobs or smaller batches.`,
  };
}

const make = Effect.gen(function* () {
  const scope = yield* AgentScope;
  if (scope.memoryKills === undefined) return;
  const platform = yield* HostProcess.Platform;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;

  const readThread = (threadId: ThreadId) =>
    projections.getThreadRecords(threadId, ["runs", "providerThreads", "providerSessions"], {
      runStatuses: ["preparing", "starting", "running", "waiting"],
      includeLatestExecutedRun: true,
    });
  type ThreadRecords = Effect.Success<ReturnType<typeof readThread>>;

  const runningRun = (thread: ThreadRecords) =>
    thread.runs.findLast((run) => run.status === "running");

  /** The kernel names no command, so with a shared process every thread at work in it is told. */
  const threadsOf = Effect.fnUntraced(function* (
    kill: Pick<AgentMemoryKill, "threadId" | "agent">,
  ) {
    if (kill.threadId !== undefined) return [yield* readThread(ThreadId.make(kill.threadId))];
    const driver = SHARED_PROCESS_DRIVERS[kill.agent];
    if (driver === undefined) return [];
    const { providerInstances } = yield* settings.getSettings;
    const isOnService = kill.agent === OPENCODE_SERVICE;
    const live = yield* projections.listActiveThreads(undefined, true);
    const threads = yield* Effect.forEach(live, ({ id }) => readThread(id));
    return threads.filter((thread) => {
      const run = runningRun(thread);
      const session = thread.providerThreads.find((row) => row.id === run?.providerThreadId);
      return (
        !isProviderNativeSubagentThread(thread.thread) &&
        thread.providerSessions.some(
          (row) =>
            row.id === session?.providerSessionId &&
            row.driver === driver &&
            (driver !== "opencode" ||
              usesService(providerInstances[row.providerInstanceId]) === isOnService),
        )
      );
    });
  });

  const tell = Effect.fn("AgentMemoryNotices.tell")(function* (
    /** Of the event, so that a thread hears of it once. */
    eventKey: string,
    { summary, detail, text }: Notice,
    records: ThreadRecords,
  ) {
    const { thread } = records;
    if (thread.archivedAt !== null || thread.deletedAt !== null) return;
    const latest = records.runs.at(-1);
    // After Stop or a failure nobody is waiting for the command, and a message would restart work.
    if (
      latest === undefined ||
      ["failed", "interrupted", "cancelled", "rolled_back"].includes(latest.status)
    ) {
      return;
    }
    const key = `${eventKey}:${thread.id}`;
    // Joins a running turn where the provider can show the agent read it, else is its next turn.
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:memory-kill:${key}`),
      threadId: thread.id,
      messageId: MessageId.make(`message:memory-kill:${key}`),
      text,
      notification: {
        source: { kind: "system", memoryKill: true },
        outcome: "failed",
        summary,
        detail,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  yield* forkParked(
    // An agent that is gone can't be told, and a message would start it again.
    Stream.runForEach(
      Stream.filter(
        scope.memoryKills,
        (kill) => kill.agentEnded !== true && kill.agentExited !== true,
      ),
      (kill) =>
        Effect.gen(function* () {
          yield* Effect.logWarning("A command an agent started was killed for memory", kill);
          const threads = yield* threadsOf(kill);
          // Also with one thread at work: another may have started it, and be done.
          const notice = memoryKillNotice(kill, kill.threadId === undefined, platform);
          yield* Effect.forEach(
            threads,
            (thread) => tell(`${kill.unit}:${kill.total}`, notice, thread),
            { discard: true },
          );
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not tell a thread that its command was killed for memory", {
              unit: kill.unit,
              cause,
            }),
          ),
        ),
    ),
  );

  if (scope.memoryRefusals === undefined) return;
  yield* forkParked(
    Stream.runForEach(scope.memoryRefusals, (refusal) =>
      Effect.gen(function* () {
        yield* Effect.logWarning("A program an agent started was refused memory", refusal);
        const notice = memoryRefusalNotice(refusal);
        yield* Effect.forEach(
          yield* threadsOf(refusal),
          (thread) => tell(`${refusal.unit}:refused:${refusal.pid}`, notice, thread),
          { discard: true },
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not tell a thread that a program was refused memory", {
            unit: refusal.unit,
            cause,
          }),
        ),
      ),
    ),
  );
});

export const layer = Layer.effectDiscard(make);
