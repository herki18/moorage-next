import { CommandId, MessageId, type RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isProviderNativeSubagentThread } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceConfig } from "@t3tools/contracts/providerInstance";
import { type AgentMemoryKill, AgentScope } from "@t3tools/shared/AgentScope";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";

const OPENCODE_SERVICE = "opencode-service";

/** Whether an instance of OpenCode uses a service that others started, not a server of its own. */
const usesService = (instance: ProviderInstanceConfig | undefined) => {
  const config = instance?.config;
  const url =
    typeof config === "object" && config !== null && "serverUrl" in config && config.serverUrl;
  return typeof url === "string" && url.trim() !== "";
};

/** Its session stays as it was when the process behind it ends, unlike those of the others. */
const KEEPS_SESSION = "cursor";

/** The end of a process and that of the turns in it are noticed apart, in either order. */
const TURN_END_BEFORE_MS = 10_000;
const TURN_END_POLL_INTERVAL = "500 millis";
const TURN_END_POLL_ATTEMPTS = 30;

const gigabytes = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

interface Notice {
  readonly summary: string;
  readonly detail: string;
  readonly text: string;
}

const ADVICE_WINDOWS =
  'Windows refuses memory at the limit, so an "out of memory" or allocation error, a stack overflow or an exit code such as 0xC0000409 comes from this.';

const reasonOf = ({ reached, limitBytes }: Pick<AgentMemoryKill, "reached" | "limitBytes">) => {
  const limit = limitBytes === undefined ? "" : ` of ${gigabytes(limitBytes)}`;
  return {
    agent: `This agent and everything it starts reached their memory limit${limit}.`,
    "all-agents": `All agents of this server together reached their memory limit${limit}.`,
    computer: "The computer ran out of memory.",
  }[reached];
};

function memoryKillNotice(
  kill: Pick<AgentMemoryKill, "count" | "reached" | "limitBytes" | "program">,
  otherThreads: boolean,
  platform: NodeJS.Platform,
): Notice {
  const many = kill.count > 1;
  const reason = reasonOf(kill);
  const what = many ? `${kill.count} processes` : "A command";
  const whose = otherThreads ? " started by this thread or by another one at work beside it" : "";
  // Windows refuses at a limit; only a computer about to run out has a program ended.
  const isRefusal = platform === "win32" && kill.reached !== "computer";
  const most =
    platform === "win32" && kill.program !== undefined
      ? ` \`${kill.program}\` held the most memory.`
      : "";
  const stop = isRefusal
    ? "failed because Windows refused more memory"
    : `${many ? "were" : "was"} stopped to free memory`;
  const detail = `${reason} ${what}${whose} ${stop}.${most} The agent carries on.`;
  const sign = isRefusal ? ADVICE_WINDOWS : 'An exit code of 137 or "Killed" comes from this.';
  return {
    summary: many
      ? `${kill.count} processes were stopped for using too much memory`
      : "A command was stopped for using too much memory",
    detail,
    text: `${detail} ${sign} Running it again unchanged will most likely end the same way. If the task still needs it, use less memory, for example with fewer parallel jobs or smaller batches${kill.reached === "agent" ? "" : ", or wait until other agents are less busy"}. Mention the stop and the limit when you report back.`,
  };
}

const make = Effect.gen(function* () {
  const scope = yield* AgentScope;
  if (scope.memoryKills === undefined) return;
  const platform = yield* HostProcess.Platform;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;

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
    kill: Pick<AgentMemoryKill, "threadId" | "agent" | "serves">,
    runAtWork: (thread: ThreadRecords) => ThreadRecords["runs"][number] | undefined = runningRun,
  ) {
    if (kill.threadId !== undefined) return [yield* readThread(ThreadId.make(kill.threadId))];
    const { agent, serves } = kill;
    if (serves === undefined ? agent !== OPENCODE_SERVICE : serves.length === 0) return [];
    const { providerInstances } = yield* settings.getSettings;
    const live = yield* projections.listActiveThreads(undefined, true);
    const threads = yield* Effect.forEach(live, ({ id }) => readThread(id));
    return threads.filter((thread) => {
      const run = runAtWork(thread);
      const session = thread.providerThreads.find((row) => row.id === run?.providerThreadId);
      return (
        !isProviderNativeSubagentThread(thread.thread) &&
        thread.providerSessions.some(
          (row) =>
            row.id === session?.providerSessionId &&
            // The service runs on its own, and doesn't say whom it serves.
            (serves === undefined
              ? row.driver === "opencode" && usesService(providerInstances[row.providerInstanceId])
              : serves.includes(row.id) || serves.includes(row.providerInstanceId)),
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

  /** Whether the turn failed with the process it ran in. Undefined while it still seems to run. */
  const endedWithProcess = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId) {
    const thread = yield* readThread(threadId);
    const run = thread.runs.find(({ id }) => id === runId);
    if (run?.status === "running") return undefined;
    if (run?.status !== "failed") return false;
    const session = thread.providerThreads.find((row) => row.id === run.providerThreadId);
    const { driver, status } =
      thread.providerSessions.find((row) => row.id === session?.providerSessionId) ?? {};
    return driver === KEEPS_SESSION || status === "error" || status === "stopped";
  });

  /**
   * A process that serves several threads is gone, and their turns with it. An entry in the thread,
   * not a message: that would start work again.
   */
  const tellOfEnd = Effect.fn("AgentMemoryNotices.tellOfEnd")(function* (
    kill: AgentMemoryKill,
    threadId: ThreadId,
    run: ThreadRecords["runs"][number],
  ) {
    let isEnded: boolean | undefined;
    for (let attempt = 0; attempt < TURN_END_POLL_ATTEMPTS && isEnded === undefined; attempt++) {
      if (attempt > 0) yield* Effect.sleep(TURN_END_POLL_INTERVAL);
      isEnded = yield* endedWithProcess(threadId, run.id);
    }
    if (isEnded !== true) return;
    const now = yield* DateTime.now;
    const commandId = CommandId.make(`server:memory-end:${kill.unit}:${run.id}`);
    yield* eventSink.write({
      events: [
        {
          id: yield* ids.allocate.event({ threadId, commandId }),
          type: "turn-item.updated",
          threadId,
          runId: run.id,
          ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: {
            id: ids.derive.runSignalTurnItem({ runId: run.id, signal: `memory-end:${kill.unit}` }),
            threadId,
            runId: run.id,
            nodeId: run.rootNodeId,
            providerThreadId: run.providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            // EventSink allocates the real position.
            ordinal: 0,
            status: "completed",
            title: "The agent ran out of memory",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "system_notice",
            level: "error",
            message: `${reasonOf(kill)} That ended the agent itself and every turn at work in it. Send a message to go on.`,
          },
        },
      ],
    });
  });

  const tellThreadsOfEnd = Effect.fnUntraced(function* (kill: AgentMemoryKill) {
    const now = yield* Clock.currentTimeMillis;
    const lastRun = (thread: ThreadRecords) =>
      thread.runs.findLast(
        ({ status, completedAt }) =>
          status === "running" ||
          (status === "failed" &&
            completedAt !== null &&
            now - DateTime.toEpochMillis(completedAt) < TURN_END_BEFORE_MS),
      );
    const threads = yield* threadsOf(kill, lastRun);
    yield* Effect.forEach(
      threads,
      (records) => {
        const run = lastRun(records);
        return run === undefined ? Effect.void : tellOfEnd(kill, records.thread.id, run);
      },
      { concurrency: "unbounded", discard: true },
    );
  });

  yield* forkParked(
    Stream.runForEach(
      Stream.filter(
        scope.memoryKills,
        // The turn of a thread with an agent of its own says it in its failure.
        (kill) => kill.agentEnded === true && kill.threadId === undefined,
      ),
      (kill) =>
        tellThreadsOfEnd(kill).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not tell threads that their agent ran out of memory", {
              unit: kill.unit,
              cause,
            }),
          ),
          Effect.forkScoped,
        ),
    ),
  );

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
});

export const layer = Layer.effectDiscard(make);
