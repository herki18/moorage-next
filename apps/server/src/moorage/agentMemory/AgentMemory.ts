import { type AuthEnvironmentScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import {
  type AgentMemoryLimit,
  type AgentMemoryOverLimit,
  type AgentMemoryPage,
  type AgentMemorySetLimitInput,
  type AgentMemorySetLimitResult,
  type AgentMemorySetting,
  AgentMemoryControlError,
} from "@t3tools/contracts/moorageMemory";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { AgentScope, type AgentMemoryFigures } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as Turns from "../turns/Turns.ts";
import {
  agentMemoryLimits,
  agentMemoryRange,
  DEFAULT_AGENT_MEMORY,
  memoryToKeepFree,
} from "./agentMemoryLimits.ts";

const GB = 1024 ** 3;
const FIGURES_INTERVAL = "2 seconds";

/** Finer steps would send every viewer an update at each reading. */
const rounded = (bytes: number) => Math.round((Math.round((bytes / GB) * 10) / 10) * GB);

const figuresOf = ({ usedBytes, swapBytes, limitBytes }: AgentMemoryFigures) => ({
  used: rounded(usedBytes),
  swap: swapBytes === undefined ? null : rounded(swapBytes),
  limit: limitBytes ?? null,
});

/** Whether a person agreed to all of that. */
const covers = (agreed: AgentMemoryOverLimit | null, { agents, together }: AgentMemoryOverLimit) =>
  agreed !== null &&
  agents.every(({ id, used }) => agreed.agents.some((one) => one.id === id && one.used >= used)) &&
  (together === null || (agreed.together !== null && agreed.together >= together));

/** What agents use of the computer's memory, and the limits they are held to. */
export class AgentMemory extends Context.Service<
  AgentMemory,
  {
    /** Reads only while somebody looks. */
    readonly page: Stream.Stream<AgentMemoryPage>;
    readonly setLimit: (
      input: AgentMemorySetLimitInput,
    ) => Effect.Effect<AgentMemorySetLimitResult, AgentMemoryControlError>;
  }
>()("t3/moorage/agentMemory/AgentMemory") {}

/** @public */
export const make = Effect.gen(function* () {
  const { memory } = yield* AgentScope;
  const settings = yield* ServerSettings.ServerSettingsService;
  const turns = yield* Turns.Turns;
  const fileSystem = yield* FileSystem.FileSystem;
  const totalMemory = yield* HostProcess.TotalMemoryBytes;
  const platform = yield* HostProcess.Platform;
  const changing = yield* Semaphore.make(1);
  const applying = yield* Semaphore.make(1);
  const changed = yield* PubSub.sliding<void>(1);
  const { managedPolicy } = settings;
  const managedBy = (setting: "agentMemory" | "turnLimits") =>
    isManagedSettingPath(managedPolicy, setting) ? (managedPolicy?.organization ?? null) : null;

  const context = yield* Effect.context<
    FileSystem.FileSystem | ManagedPolicy.ManagedPolicy | ServerConfig.ServerConfig
  >();
  /**
   * Undefined while the settings file can't be read. The server then goes by its defaults, which
   * may be lower than what the owner chose, and would end what runs.
   */
  const knownSetting = Effect.all([
    settings.getSettings,
    ServerSettings.readServerSettingsFileReport,
  ]).pipe(
    Effect.map(([{ agentMemory }, report]) => {
      const isRejected = Option.isSome(report) && report.value._tag === "Rejected";
      return isRejected && managedBy("agentMemory") === null ? undefined : agentMemory;
    }),
    Effect.orElseSucceed(() => undefined),
    Effect.provideContext(context),
  );
  const currentSetting = settings.getSettings.pipe(
    Effect.map(({ agentMemory }) => agentMemory),
    Effect.orElseSucceed(() => DEFAULT_AGENT_MEMORY),
  );
  let wasRefused = false;
  let appliedTotal = totalMemory();
  /** Always what the setting says now: an older change must not win over a newer one. */
  const apply = applying.withPermit(
    Effect.gen(function* () {
      if (memory === undefined) return true;
      appliedTotal = totalMemory();
      const setting = yield* knownSetting;
      if (setting === undefined) {
        yield* Effect.logWarning("Memory limits of agents stay as they are: no readable settings");
        return true;
      }
      const isApplied = yield* memory.applyLimits(setting);
      wasRefused = !isApplied;
      yield* PubSub.publish(changed, undefined);
      return isApplied;
    }),
  );
  const settingsChanges = yield* settings.subscribeChanges;
  yield* apply.pipe(
    Effect.andThen(
      settingsChanges.pipe(
        Stream.map(({ agentMemory }) => JSON.stringify(agentMemory)),
        Stream.changes,
        Stream.runForEach(() => apply),
      ),
    ),
    Effect.forkScoped,
  );

  const readSwap = fileSystem.readFileString("/proc/meminfo").pipe(
    Effect.map((text) => {
      const read = (name: string) =>
        Number(new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(text)?.[1] ?? 0) * 1024;
      const total = read("SwapTotal");
      return total === 0 ? null : { total, used: rounded(total - read("SwapFree")) };
    }),
    Effect.orElseSucceed(() => null),
  );

  const readPage = Effect.gen(function* () {
    if (memory !== undefined && totalMemory() !== appliedTotal) yield* apply;
    const use = memory === undefined ? undefined : yield* memory.use;
    const setting = yield* currentSetting;
    const limits = agentMemoryLimits(totalMemory(), setting, platform);
    const range = agentMemoryRange(totalMemory(), platform);
    const one: AgentMemoryLimit = {
      chosen: setting.oneAgentBytes,
      counts: limits.one.max,
      default: Math.min(range.one.default, limits.all.max),
      least: range.one.least,
      most: limits.all.max,
    };
    const all: AgentMemoryLimit = {
      chosen: setting.allAgentsBytes,
      counts: limits.all.max,
      ...range.all,
    };
    // The next launch tries again, and so does the scope itself.
    wasRefused &&=
      use !== undefined &&
      (use.all.limitBytes !== limits.all.max ||
        use.agents.some(({ limitBytes }) => limitBytes !== limits.one.max));
    return {
      agents:
        use === undefined
          ? null
          : {
              together: figuresOf(use.all),
              each: use.agents
                .map(({ unit, agent, threadId, ...figures }) => ({
                  ...figuresOf(figures),
                  id: unit,
                  agent,
                  thread: threadId === undefined ? null : ThreadId.make(threadId),
                }))
                // By what is shown, or idle ones would change places at each reading.
                .toSorted((left, right) => right.used - left.used || (left.id < right.id ? -1 : 1)),
              one,
              all,
              isReserved: platform === "win32",
              isRefused: wasRefused,
              ...(platform === "win32" ? { keepsFree: memoryToKeepFree(totalMemory()) } : {}),
              ...(use.notHeld === undefined ? {} : { notHeld: use.notHeld }),
              managedBy: managedBy("agentMemory"),
            },
      swap: yield* readSwap,
      buildsManagedBy: managedBy("turnLimits"),
    } satisfies AgentMemoryPage;
  });

  const page = yield* Stream.merge(Stream.tick(FIGURES_INTERVAL), Stream.fromPubSub(changed)).pipe(
    Stream.mapEffect(() => readPage),
    Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
    Stream.share({ capacity: 1, strategy: "sliding", replay: 1 }),
  );

  const failed = (cause: unknown) => new AgentMemoryControlError({ reason: "failed", cause });

  const setBuildsLimit = Effect.fnUntraced(function* (bytes: number | null) {
    if (managedBy("turnLimits") !== null) {
      return yield* new AgentMemoryControlError({ reason: "managed" });
    }
    if (bytes !== null && (bytes < GB || bytes > totalMemory())) {
      return yield* new AgentMemoryControlError({ reason: "out-of-range" });
    }
    yield* turns.setMemory(bytes).pipe(
      Effect.mapError((cause) => {
        switch (cause.reason) {
          case "not-installed":
            return new AgentMemoryControlError({ reason: "not-supported" });
          case "kept-elsewhere":
          case "left-alone":
            return new AgentMemoryControlError({ reason: "kept-elsewhere" });
          default:
            return failed(cause);
        }
      }),
    );
  });

  const setAgentsLimit = Effect.fnUntraced(function* (
    input: AgentMemorySetLimitInput & { readonly of: "one-agent" | "all-agents" },
  ) {
    const use = memory === undefined ? undefined : yield* memory.use;
    if (use === undefined) return yield* new AgentMemoryControlError({ reason: "not-supported" });
    if (managedBy("agentMemory") !== null) {
      return yield* new AgentMemoryControlError({ reason: "managed" });
    }
    const { of, bytes } = input;
    const setting = yield* settings.getSettings.pipe(
      Effect.map(({ agentMemory }) => agentMemory),
      Effect.mapError(failed),
    );
    const patch: Partial<AgentMemorySetting> =
      of === "one-agent" ? { oneAgentBytes: bytes } : { allAgentsBytes: bytes };
    const next = agentMemoryLimits(totalMemory(), { ...setting, ...patch }, platform);
    if (bytes !== null && (of === "one-agent" ? next.one.max : next.all.max) !== bytes) {
      return yield* new AgentMemoryControlError({ reason: "out-of-range" });
    }
    const over: AgentMemoryOverLimit = {
      agents: use.agents
        .filter(({ usedBytes }) => usedBytes > next.one.max)
        .map(({ unit, usedBytes }) => ({ id: unit, used: rounded(usedBytes) })),
      together: use.all.usedBytes > next.all.max ? rounded(use.all.usedBytes) : null,
    };
    if ((over.agents.length > 0 || over.together !== null) && !covers(input.agreed, over)) {
      return { _tag: "WouldEnd", ...over } satisfies AgentMemorySetLimitResult;
    }
    yield* settings.updateSettings({ agentMemory: patch }).pipe(Effect.mapError(failed));
    if (!(yield* apply)) return yield* new AgentMemoryControlError({ reason: "refused" });
    return undefined;
  });

  return AgentMemory.of({
    page,
    setLimit: Effect.fn("AgentMemory.setLimit")((input) => {
      const { of } = input;
      const change =
        of === "builds" ? setBuildsLimit(input.bytes) : setAgentsLimit({ ...input, of });
      return changing
        .withPermit(change)
        .pipe(Effect.map((result): AgentMemorySetLimitResult => result ?? { _tag: "Done" }));
    }),
  });
});

export const layer = Layer.effect(AgentMemory, make);

/** The handlers of `moorage.memory.*` for a connection with these permissions. */
export const makeMemoryRpcHandlers = Effect.fnUntraced(function* (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
) {
  const service = yield* AgentMemory;
  const showsThreads = scopes.includes(AuthSettingsWriteScope);
  return {
    [WS_METHODS.moorageMemoryPage]: () =>
      showsThreads ? service.page : service.page.pipe(Stream.map(withoutThreads)),
    [WS_METHODS.moorageMemorySetLimit]: (input: AgentMemorySetLimitInput) =>
      service.setLimit(input),
  };
});

/** People who may only look don't learn whose agents they are. */
const withoutThreads = (page: AgentMemoryPage): AgentMemoryPage => ({
  ...page,
  agents: page.agents && {
    ...page.agents,
    each: page.agents.each.map(({ thread: _thread, ...row }) => row),
  },
});
