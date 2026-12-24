import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AuthOrchestrationReadScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { AgentMemorySetting } from "@t3tools/contracts/moorageMemory";
import type { AgentMemoryEnd } from "@t3tools/contracts/moorageTurns";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { AgentScope, type AgentMemoryKill, type AgentMemoryUse } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { RPC_REQUIRED_SCOPES } from "../../auth/RpcAuthorization.ts";
import * as ServerConfig from "../../config.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as Turns from "../turns/Turns.ts";
import * as AgentMemory from "./AgentMemory.ts";
import * as AgentMemoryEnds from "./agentMemoryEnds.ts";

const GiB = 1024 ** 3;

function setup(options: { readonly isLocked?: boolean; readonly isBroken?: boolean } = {}) {
  const applied: Array<AgentMemorySetting> = [];
  const system = { refuses: false };
  const use = {
    all: { usedBytes: 9 * GiB, swapBytes: 0, limitBytes: 36 * GiB },
    agents: [
      {
        unit: "a",
        agent: "claude",
        threadId: "thread-1",
        usedBytes: 9 * GiB,
        swapBytes: 0,
        limitBytes: 16 * GiB,
      },
    ],
  } satisfies AgentMemoryUse;
  const layer = AgentMemory.layer.pipe(
    Layer.provideMerge(
      options.isLocked
        ? ServerSettings.layerTest({}, { organization: "Example", lockedSettings: ["agentMemory"] })
        : ServerSettings.layerTest(),
    ),
    Layer.provide(
      Layer.effectDiscard(
        Effect.gen(function* () {
          if (options.isBroken !== true) return;
          const { settingsPath } = yield* ServerConfig.ServerConfig;
          yield* (yield* FileSystem.FileSystem).writeFileString(settingsPath, `{"agentMemory":`);
        }),
      ).pipe(
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: "agent-memory-" }).pipe(
            Layer.provideMerge(Layer.merge(NodeServices.layer, ManagedPolicy.layerTest())),
          ),
        ),
      ),
    ),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HostProcess.TotalMemoryBytes, () => 60 * GiB),
        Layer.succeed(Turns.Turns, {} as Turns.Turns["Service"]),
        Layer.succeed(AgentScope, {
          ...AgentScope.defaultValue(),
          memory: {
            applyLimits: (setting) =>
              Effect.sync(() => {
                applied.push(setting);
                return !system.refuses;
              }),
            use: Effect.succeed(use),
          },
        }),
      ),
    ),
  );
  return { layer, applied, system };
}

const seePage = (scope: typeof AuthOrchestrationReadScope | typeof AuthSettingsWriteScope) =>
  AgentMemory.makeMemoryRpcHandlers([scope]).pipe(
    Effect.flatMap((handlers) => handlers[WS_METHODS.moorageMemoryPage]().pipe(Stream.runHead)),
    Effect.flatMap(Effect.fromOption),
  );

it.live("asks before a limit that ends something, and applies it at once after that", () => {
  const { layer, applied, system } = setup();
  return Effect.gen(function* () {
    const memory = yield* AgentMemory.AgentMemory;
    const settings = yield* ServerSettings.ServerSettingsService;
    const lower = { of: "one-agent", bytes: 4 * GiB, agreed: null } as const;
    const asked = { _tag: "WouldEnd", agents: [{ id: "a", used: 9 * GiB }], together: null };
    expect(yield* memory.setLimit(lower)).toEqual(asked);
    expect((yield* settings.getSettings).agentMemory.oneAgentBytes).toBe(null);
    expect(applied.every(({ oneAgentBytes }) => oneAgentBytes === null)).toBe(true);

    // Said to a smaller number, or before another agent grew too large.
    for (const agents of [[{ id: "a", used: 8 * GiB }], [{ id: "b", used: 9 * GiB }]]) {
      const agreed = { agents, together: null };
      expect(yield* memory.setLimit({ ...lower, agreed })).toEqual(asked);
    }
    const agreed = { agents: asked.agents, together: null };
    expect(yield* memory.setLimit({ ...lower, agreed })).toEqual({ _tag: "Done" });
    expect(applied.at(-1)).toEqual({ oneAgentBytes: 4 * GiB, allAgentsBytes: null });
    // Too much together, though none has too much alone.
    expect(yield* memory.setLimit({ of: "all-agents", bytes: 8 * GiB, agreed })).toMatchObject({
      _tag: "WouldEnd",
      together: 9 * GiB,
    });

    for (const bytes of [1, 59 * GiB]) {
      const refused = yield* Effect.flip(memory.setLimit({ ...lower, bytes, agreed }));
      expect(refused.reason).toBe("out-of-range");
    }
    system.refuses = true;
    const refused = yield* Effect.flip(memory.setLimit({ ...lower, bytes: null }));
    expect(refused.reason).toBe("refused");
    expect((yield* seePage(AuthSettingsWriteScope)).agents).toMatchObject({
      isRefused: true,
      one: { chosen: null },
    });
  }).pipe(Effect.provide(layer));
});

it.live("leaves every limit as it is while the settings can't be read", () => {
  const { layer, applied } = setup({ isBroken: true });
  return Effect.gen(function* () {
    const memory = yield* AgentMemory.AgentMemory;
    yield* memory.setLimit({ of: "one-agent", bytes: null, agreed: null });
    expect(applied).toEqual([]);
  }).pipe(Effect.provide(layer));
});

it.live("tells those who may only look the figures, but not whose agents they are", () => {
  const { layer } = setup({ isLocked: true });
  return Effect.gen(function* () {
    expect((yield* seePage(AuthSettingsWriteScope)).agents).toMatchObject({
      managedBy: "Example",
      each: [{ thread: "thread-1" }],
    });
    const seen = yield* seePage(AuthOrchestrationReadScope);
    expect(seen.agents?.each).toMatchObject([{ agent: "claude", used: 9 * GiB }]);
    expect(JSON.stringify(seen)).not.toContain("thread-1");
    expect(RPC_REQUIRED_SCOPES[WS_METHODS.moorageMemorySetLimit]).toBe(AuthSettingsWriteScope);
    const memory = yield* AgentMemory.AgentMemory;
    const refused = yield* Effect.flip(
      memory.setLimit({ of: "one-agent", bytes: null, agreed: null }),
    );
    expect(refused.reason).toBe("managed");
  }).pipe(Effect.provide(layer));
});

it.live("still knows after a restart what was ended for memory, for two weeks", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const end: AgentMemoryEnd = {
      ended: now - 60,
      agent: "claude",
      thread: null,
      count: 1,
      reached: "agent",
      limit: 4 * GiB,
    };
    yield* fileSystem.makeDirectory(stateDir, { recursive: true });
    const file = path.join(stateDir, "agent-memory-ends.json");
    yield* fileSystem.writeFileString(
      file,
      JSON.stringify([end, { ...end, ended: now - 15 * 24 * 60 * 60 }]),
    );
    const kill: AgentMemoryKill = {
      unit: "b",
      agent: "codex",
      threadId: undefined,
      count: 2,
      total: 2,
      reached: "computer",
      limitBytes: undefined,
      program: "node",
    };
    const live = { ...AgentScope.defaultValue(), memoryKills: Stream.make(kill) };
    const newer = { agent: "codex", count: 2, limit: null, program: "node" };
    yield* Effect.scoped(
      Effect.gen(function* () {
        const ends = yield* AgentMemoryEnds.make(Effect.void);
        yield* SubscriptionRef.changes(ends).pipe(
          Stream.filter((all) => all.length > 1),
          Stream.runHead,
        );
        // The file is written after everyone was told.
        yield* fileSystem
          .readFileString(file)
          .pipe(Effect.repeat({ until: (text) => text.includes("codex") }));
      }).pipe(Effect.provideService(AgentScope, live)),
    );
    const again = yield* Effect.scoped(
      Effect.flatMap(AgentMemoryEnds.make(Effect.void), SubscriptionRef.get),
    );
    expect(again).toMatchObject([newer, end]);
    expect(again).toHaveLength(2);
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "agent-memory-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);
