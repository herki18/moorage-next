import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderReplayEntry } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings, CodexSettings } from "@t3tools/contracts/settings";
import type { AcpSessionRuntime } from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  AcpScript,
  type FakeAcpRuntimeAttachment,
  makeFakeAcpRuntime,
} from "@t3tools/provider-acp/testing";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import { makeAcpRegistryAdapter } from "@t3tools/provider-acp-registry/testing";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as CursorAgentSdk from "@t3tools/provider-cursor/server/CursorAgentSdk";
import { makeCursorAdapter } from "@t3tools/provider-cursor/testing";
import { FxSettings } from "@t3tools/provider-fx/settings";
import { makeFxAdapter } from "@t3tools/provider-fx/testing";
import { KiroSettings } from "@t3tools/provider-kiro/settings";
import { makeKiroAdapter } from "@t3tools/provider-kiro/testing";
import * as OpenCode2Adapter from "@t3tools/provider-opencode/server/v2/adapter";
import * as OpenCode2Server from "@t3tools/provider-opencode/server/v2/OpenCode2Server";
import { t3McpServerName } from "@t3tools/provider-opencode/testing";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { makeMuseAdapter } from "../../../../../packages/provider-muse/src/server/adapter.ts";
import {
  ENABLED_MUSE_SETTINGS,
  makeFakeMuse,
} from "../../../../../packages/provider-muse/src/server/fakeMuseHost.ts";
import {
  FakeCopilotRuntime,
  makeFakeCopilotAdapter,
} from "../../../../../packages/provider-copilot/src/server/fakeCopilotSdk.ts";
import { makeCursorRunner } from "../../../../../packages/provider-cursor/src/server/fakeCursorRunner.ts";
import {
  makeFakePi,
  makeFakePiAdapter,
} from "../../../../../packages/provider-pi/src/server/fakePi.testkit.ts";
import {
  PI_T3_PRODUCT_INSTRUCTIONS_COMMAND,
  piMcpConfig,
} from "../../../../../packages/provider-pi/src/server/mcpExtensionSource.ts";
import { makeOpenCodeAdapter } from "../../../../../packages/provider-opencode/src/server/adapter.ts";
import * as OpenCodeRuntime from "../../../../../packages/provider-opencode/src/server/OpenCodeRuntime.ts";
import { OpenCodeSettings } from "../../../../../packages/provider-opencode/src/settings.ts";
import * as ServerConfig from "../../config.ts";
import { makeAntigravityAdapter } from "../../orchestration-v2/Adapters/AntigravityAdapter.ts";
import * as ClaudeAdapter from "../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import { makeFakeClaudeQueryRunner } from "../../orchestration-v2/Adapters/ClaudeQueryFake.ts";
import * as CodexAdapter from "../../orchestration-v2/Adapters/CodexAdapter.ts";
import { CODEX_DEFAULT_INSTANCE_ID } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { makeFakeCodexClient } from "../../orchestration-v2/Adapters/CodexFakeClient.ts";
import { replayServer } from "../../orchestration-v2/Adapters/OpenCode2Adapter.testkit.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import { BUILT_IN_DRIVERS } from "../../provider/builtInDrivers.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { agentRules } from "./agentRules.ts";
import { setTurnInstalled } from "./heavyCommands.ts";

const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});
const OPENCODE_SETTINGS = Schema.decodeSync(OpenCodeSettings)({});
const KIRO_SETTINGS = Schema.decodeSync(KiroSettings)({});
const FX_SETTINGS = Schema.decodeSync(FxSettings)({});
const ACP_REGISTRY_SETTINGS = Schema.decodeSync(AcpRegistrySettings)({
  enabled: true,
  agentId: "fixture",
});
const WORK = "/work/rules";
const THREAD = ThreadId.make("thread:rules");
/** A request during which Muse Code compacts the conversation. */
const COMPACTED = "Long work";

/** A phrase of each rule that no text of T3 Code has. */
const RULES = {
  work: "Every code change you make has a Work Item behind it",
  handingOver: "in the user's message is an exact order",
  visuals: "are this app's artifacts: always",
  heavyCommands: "Heavy commands take turns on this computer",
  project: "Written in British English.",
};
const policyFor = (driver: string): Partial<ProviderAdapter.ProviderAdapterRuntimePolicy> => ({
  runtimeMode: "full-access",
  cwd: WORK,
  productInstructions: [
    ...agentRules({
      driver,
      capabilities: new Set(["orchestration", "work", "skills", "skills-propose"]),
      helper: false,
    }),
    { kind: "project", slug: "app", name: "App", version: 1, text: RULES.project },
  ],
});

const countOf = (texts: ReadonlyArray<string>, phrase: string) =>
  texts.join("\n").split(phrase).length - 1;

interface Agent {
  readonly adapter: ProviderAdapter.ProviderAdapter["Service"];
  readonly model?: string;
  /** What is before the agent after its turns: every message, and system text as it stands. */
  readonly told: () => ReadonlyArray<string>;
  /** What the agents it starts by itself are told, for a provider that lets T3 Code tell them. */
  readonly subagentTold?: () => Effect.Effect<ReadonlyArray<string>>;
}
type MakeAgent = Effect.Effect<
  Agent,
  never,
  AdapterHarness.TestServices | PortScanner.PortDiscovery | ServerConfig.ServerConfig | Scope.Scope
>;

const acp = <E, R>(
  makeAdapter: (
    makeRuntime: (input: FakeAcpRuntimeAttachment) => Effect.Effect<AcpSessionRuntime["Service"]>,
  ) => Effect.Effect<ProviderAdapter.ProviderAdapter["Service"], E, R>,
  { model = "default", modes = [] }: { model?: string; modes?: ReadonlyArray<string> } = {},
) =>
  Effect.gen(function* () {
    const [mode] = modes;
    const fake = yield* makeFakeAcpRuntime({
      configOptions: [
        ...(model === "default" ? [] : [AcpScript.selectOption("model", "model", model, [model])]),
        ...(mode === undefined ? [] : [AcpScript.selectOption("mode", "mode", mode, modes)]),
      ],
      ...(mode === undefined
        ? {}
        : {
            modes: { currentModeId: mode, availableModes: modes.map((id) => ({ id, name: id })) },
          }),
    });
    const adapter = yield* makeAdapter((input) => Effect.succeed(fake.attach(input)));
    return {
      adapter,
      model,
      told: () => fake.controller.prompts().map((sent) => encodeJson(sent)),
    };
  }).pipe(Effect.orDie);

const claude = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const fake = yield* makeFakeClaudeQueryRunner({});
  const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
    instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
    settings: CLAUDE_SETTINGS,
    environment: {},
    attachmentsDir: yield* fileSystem.makeTempDirectoryScoped(),
    fileSystem,
    path: yield* Path.Path,
    random: yield* SecureRandom.SecureRandom,
    idAllocator: yield* IdAllocator.IdAllocatorV2,
    queryRunner: fake.runner,
  });
  return {
    adapter,
    model: "claude-sonnet-4-6",
    told: () => [
      encodeJson(fake.controller.latestOptions()?.systemPrompt),
      ...fake.controller.offers().map((offer) => encodeJson(offer)),
    ],
    subagentTold: () =>
      Effect.promise(async () => {
        const hook = fake.controller.latestOptions()?.hooks?.SubagentStart?.[0]?.hooks[0];
        const { signal } = new AbortController();
        return [encodeJson(await hook?.({} as never, undefined, { signal }))];
      }),
  };
});

const codex = Effect.gen(function* () {
  const fake = yield* makeFakeCodexClient({});
  const adapter = yield* CodexAdapter.createCodexAdapter({
    instanceId: CODEX_DEFAULT_INSTANCE_ID,
    displayName: undefined,
    environment: [],
    enabled: true,
    config: CODEX_SETTINGS,
  }).pipe(Effect.provide(Layer.merge(fake.factoryLayer, ServerSettings.layerTest())));
  // Codex compares the entries of each turn with those it has, so the last ones are what it holds.
  return {
    adapter,
    model: "gpt-5.4",
    told: () => [
      encodeJson(fake.controller.requests().findLast(({ method }) => method === "turn/start")),
    ],
  };
});

const cursor = Effect.gen(function* () {
  const sent: Array<string> = [];
  const runner = makeCursorRunner({});
  const adapter = yield* makeCursorAdapter({
    instanceId: ProviderInstanceId.make("cursor"),
    environment: { CURSOR_API_KEY: "test-key" },
  }).pipe(
    Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
      ...runner,
      open: (input) =>
        Effect.map(runner.open(input), (session) => ({
          ...session,
          send: (message) => {
            sent.push(encodeJson(message.message));
            return session.send(message);
          },
        })),
    }),
  );
  return { adapter, told: () => sent };
});

const copilot = Effect.gen(function* () {
  const runtime = new FakeCopilotRuntime();
  return {
    adapter: yield* makeFakeCopilotAdapter(runtime),
    model: "auto",
    // Loading the session again is what a changed system message costs.
    told: () => runtime.sessions.map(({ options }) => encodeJson(options.systemMessage)),
  };
});

const muse = Effect.gen(function* () {
  const fake = yield* makeFakeMuse({
    grantedCapabilities: ["sessions", "turns", "approvals", "sessionMcp"],
    onTurnStart: ({ turnId, prompt, fake: host }) => {
      if (prompt === COMPACTED) {
        const item = { itemId: "summary", kind: "compaction", revision: 1, status: "completed" };
        host.emitSync("item/completed", { item: { ...item, turnId } });
      }
      host.emitTextTurn(turnId, "Done");
    },
  });
  const adapter = yield* makeMuseAdapter({
    instanceId: ProviderInstanceId.make("muse"),
    settings: ENABLED_MUSE_SETTINGS,
    environment: {},
    createHost: async () => fake.host,
  });
  return {
    adapter,
    told: () =>
      fake.calls.flatMap(({ method, params }) =>
        method === "turn/start" ? [encodeJson(params.input)] : [],
      ),
  };
});

const pi = Effect.gen(function* () {
  const fake = yield* makeFakePi({ autoCompletePrompt: true, killExitsProcess: true });
  const command = `/${PI_T3_PRODUCT_INSTRUCTIONS_COMMAND} `;
  return {
    adapter: yield* makeFakePiAdapter(fake),
    // The command replaces what the extension puts into the system prompt beside T3 Code's texts.
    told: () => {
      const last = fake
        .allRequests()
        .map(({ message }) => String(message))
        .findLast((message) => message.startsWith(command));
      return [
        decodeURIComponent(last?.slice(command.length) ?? ""),
        piMcpConfig.ORCHESTRATION_INSTRUCTIONS,
      ];
    },
  };
});

const openCode1 = Effect.gen(function* () {
  const system: Array<string> = [];
  const queued: Array<unknown> = [];
  let wake: (() => void) | undefined;
  const push = (event: unknown) => {
    queued.push(event);
    wake?.();
  };
  const ok = (data: unknown) => ({ data });
  const session = { id: "root", time: { created: 1, updated: 1 } };
  const client = {
    event: {
      subscribe: async (_input: unknown, { signal }: { signal: AbortSignal }) => ({
        stream: (async function* () {
          signal.addEventListener("abort", () => wake?.(), { once: true });
          while (!signal.aborted) {
            if (queued.length > 0) yield queued.shift();
            else await new Promise<void>((resolve) => (wake = resolve));
          }
        })(),
      }),
    },
    mcp: {
      add: async () => ok(true),
      status: async () => ok({ "t3-code": { status: "connected" } }),
    },
    session: {
      create: async () => ok(session),
      get: async () => ok(session),
      update: async () => ok(session),
      messages: async () => ok([]),
      children: async () => ok([]),
      abort: async () => ok(true),
      promptAsync: async (prompt: { readonly messageID: string; readonly system?: string }) => {
        // OpenCode uses the system text of the newest message only.
        system.push(prompt.system ?? "");
        push({
          type: "message.updated",
          properties: {
            sessionID: "root",
            info: { id: prompt.messageID, sessionID: "root", role: "user", time: { created: 1 } },
          },
        });
        push({
          type: "session.status",
          properties: { sessionID: "root", status: { type: "busy" } },
        });
        push({
          type: "session.status",
          properties: { sessionID: "root", status: { type: "idle" } },
        });
        push({ type: "session.idle", properties: { sessionID: "root" } });
        return ok(true);
      },
    },
  };
  const adapter = yield* makeOpenCodeAdapter({
    instanceId: ProviderInstanceId.make("opencode"),
    settings: OPENCODE_SETTINGS,
    environment: {},
  }).pipe(
    Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, {
      connectToOpenCodeServer: () =>
        Effect.succeed({
          url: "http://test.invalid",
          version: "1.14.19",
          external: false,
          exitCode: Effect.never,
        }),
      createOpenCodeSdkClient: () => Effect.succeed(client),
    } as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"]),
  );
  return { adapter, model: "anthropic/claude-sonnet", told: () => system.slice(-1) };
});

const SESSION = "ses_rules";
const CHILD = "ses_rules_child";

/** What OpenCode 2 answers in two turns, the first of which starts a subagent of its own. */
const openCode2Entries = (server: string): ReadonlyArray<ProviderReplayEntry> => {
  const location = { directory: WORK };
  const model = { id: "big-pickle", providerID: "opencode", variant: "default" };
  const expect = (type: string, input: unknown = "<any>"): ProviderReplayEntry => ({
    type: "expect_outbound",
    frame: input === undefined ? { type } : { type, input },
  });
  const answer = (operation: string, data: unknown): ProviderReplayEntry => ({
    type: "emit_inbound",
    frame: { type: "sdk.response", operation, data },
  });
  const request = (type: string, data: unknown) => [expect(type), answer(type, data)];
  const event = (type: string, data: object): ProviderReplayEntry => ({
    type: "emit_inbound",
    frame: {
      type: "sdk.event",
      event: {
        id: `evt_${type}`,
        created: 1,
        type,
        data,
        durable: { aggregateID: SESSION, seq: 1, version: 1 },
      },
    },
  });
  const prompt = request("session.prompt", {
    data: {
      id: "msg_prompt",
      sessionID: SESSION,
      time: { created: 1 },
      type: "user",
      payload: { text: "hi" },
      delivery: "steer",
    },
  });
  const finish = event("session.execution.succeeded", { sessionID: SESSION });
  const tool = { sessionID: SESSION, assistantMessageID: "msg_assistant", id: "call_1" };
  return [
    { type: "expect_outbound", frame: { type: "event.subscribe" } },
    ...request("model.list", {
      location,
      data: [
        {
          id: "big-pickle",
          modelID: "big-pickle",
          providerID: "opencode",
          name: "Big Pickle",
          package: "@opencode/ai/providers/openai-compatible",
          settings: {},
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          variants: [],
          time: { released: 1 },
          cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
          status: "active",
          enabled: true,
          limit: { context: 200_000, output: 32_000 },
        },
      ],
    }),
    ...request("session.create", {
      data: {
        id: SESSION,
        title: "Rules",
        permissions: [],
        projectID: "global",
        model,
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: 1, updated: 1 },
        location,
      },
    }),
    ...request("mcp.add", null),
    ...request("mcp.list", {
      location,
      data: [{ name: server, status: { status: "connected" } }],
    }),
    ...request("session.instructions.entry.put", null),
    ...prompt,
    event("session.execution.started", { sessionID: SESSION }),
    event("session.tool.input.started", { ...tool, name: "subagent" }),
    event("session.tool.called", {
      ...tool,
      name: "subagent",
      input: { description: "Look", prompt: "work" },
      executed: false,
    }),
    event("session.created", {
      sessionID: CHILD,
      slug: "child",
      version: "2.0.18",
      projectID: "global",
      parentID: SESSION,
      location,
      subpath: "",
      title: "Look",
      agent: "general",
      model,
    }),
    ...request("session.instructions.entry.put", null),
    finish,
    // Nothing is told again in the second turn.
    ...request("mcp.add", null),
    ...prompt,
    finish,
    ...request("mcp.remove", null),
  ];
};

const openCode2 = Effect.gen(function* () {
  const told: Array<{ readonly sessionID: string; readonly value: string }> = [];
  const server = yield* replayServer({
    provider: ProviderDriverKind.make("opencode"),
    protocol: "opencode2-http.sse",
    version: "2.2.6",
    scenario: "moorage_rules",
    entries: openCode2Entries(yield* t3McpServerName(THREAD)),
  });
  const recording = OpenCode2Server.OpenCode2Server.of({
    ...server,
    withConnection: (use) =>
      server.withConnection((connection) => {
        const { client } = connection;
        const { entry } = client.session.instructions;
        const put: typeof entry.put = (input) => {
          told.push({ sessionID: input.sessionID, value: encodeJson(input.value) });
          return entry.put(input);
        };
        const instructions = { ...client.session.instructions, entry: { ...entry, put } };
        return use({
          ...connection,
          client: { ...client, session: { ...client.session, instructions } },
        });
      }),
  });
  const adapter = yield* OpenCode2Adapter.make(ProviderInstanceId.make("opencode")).pipe(
    Effect.provideService(OpenCode2Server.OpenCode2Server, recording),
  );
  const inSession = (id: string) =>
    told.flatMap(({ sessionID, value }) => (sessionID === id ? [value] : []));
  return {
    adapter,
    model: "opencode/big-pickle",
    told: () => inSession(SESSION),
    subagentTold: () => Effect.sync(() => inSession(CHILD)),
  };
});

/** Every provider there is, with each way it has to talk to its agent. */
const AGENTS: Record<string, ReadonlyArray<MakeAgent>> = {
  claudeAgent: [Effect.orDie(claude)],
  codex: [Effect.orDie(codex)],
  cursor: [Effect.orDie(cursor)],
  githubCopilot: [Effect.orDie(copilot)],
  muse: [Effect.orDie(muse)],
  pi: [Effect.orDie(pi)],
  opencode: [Effect.orDie(openCode1), Effect.orDie(openCode2)],
  antigravity: [
    acp(
      (makeRuntime) =>
        Effect.flatMap(resolveSelfInvocation(), (selfInvocation) =>
          makeAntigravityAdapter({
            instanceId: ProviderInstanceId.make("antigravity"),
            selfInvocation,
            makeRuntime,
            withProcess: (_stop, task) => task,
            defaultModel: Effect.succeed("gemini-3.1-pro"),
          }),
        ),
      { model: "gemini-3.1-pro" },
    ),
  ],
  kiro: [
    acp((makeRuntime) =>
      Effect.flatMap(resolveSelfInvocation(), (selfInvocation) =>
        makeKiroAdapter({
          instanceId: ProviderInstanceId.make("kiro"),
          settings: KIRO_SETTINGS,
          environment: {},
          selfInvocation,
          makeRuntime,
        }),
      ),
    ),
  ],
  fx: [
    acp(
      (makeRuntime) =>
        Effect.flatMap(resolveSelfInvocation(), (selfInvocation) =>
          makeFxAdapter({
            instanceId: ProviderInstanceId.make("fx"),
            settings: FX_SETTINGS,
            environment: {},
            selfInvocation,
            makeRuntime,
          }),
        ),
      { modes: ["ask", "auto", "full-access"] },
    ),
  ],
  acpRegistry: [
    acp((makeRuntime) =>
      Effect.flatMap(resolveSelfInvocation(), (selfInvocation) =>
        makeAcpRegistryAdapter({
          instanceId: ProviderInstanceId.make("acp"),
          settings: ACP_REGISTRY_SETTINGS,
          environment: {},
          selfInvocation,
          makeRuntime,
        }).pipe(
          Effect.provide(
            AcpRegistrySupport.layerFromHost.pipe(
              Layer.provide(
                Layer.succeed(
                  HttpClient.HttpClient,
                  HttpClient.make((request) =>
                    Effect.succeed(
                      HttpClientResponse.fromWeb(
                        request,
                        Response.json({ version: "1.0.0", agents: [] }),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  ],
};

const layer = Layer.mergeAll(
  ProviderContinuationRequests.layer,
  PortScanner.layerTest,
  ServerConfig.layerTest(process.cwd(), { prefix: "moorage-rules-" }),
).pipe(Layer.provideMerge(AdapterHarness.testLayer()));

describe("agentRules", () => {
  it("are tried with every provider", () => {
    assert.sameMembers(
      Object.keys(AGENTS),
      BUILT_IN_DRIVERS.map(({ driverKind }) => String(driverKind)),
    );
  });

  const openThread = Effect.fnUntraced(function* (driver: string, agent: Agent) {
    const runtimePolicy = policyFor(driver);
    const harness = yield* AdapterHarness.open(agent.adapter, {
      threadId: THREAD,
      runtimePolicy,
      model: agent.model ?? "default",
    });
    const thread = yield* harness.ensureThread({ runtimePolicy });
    return Effect.fnUntraced(function* (request: string) {
      const { terminal } = yield* thread.turn(request, { runtimePolicy });
      assert.equal(terminal.status, "completed");
    });
  });
  const found = (texts: ReadonlyArray<string>) =>
    Object.fromEntries(
      Object.entries(RULES).map(([rule, phrase]) => [rule, countOf(texts, phrase)]),
    );

  it.effect.each(
    Object.entries(AGENTS).flatMap(([driver, ways]) =>
      ways.map((make, index) => ({ driver, way: index + 1, make })),
    ),
  )("reach a $driver agent once, by way $way", ({ driver, make }) =>
    Effect.gen(function* () {
      setTurnInstalled(true);
      yield* Effect.addFinalizer(() => Effect.sync(() => setTurnInstalled(false)));
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("home"),
        threadId: THREAD,
        providerSessionId: "mcp",
        providerInstanceId: ProviderInstanceId.make(driver),
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer test",
        browserToolsAvailable: false,
        capabilities: new Set(["orchestration", "work"]),
      });
      const agent = yield* make;
      const send = yield* openThread(driver, agent);
      yield* send("First");
      yield* send("Second");
      const once = { work: 1, handingOver: 1, visuals: 1, heavyCommands: 1, project: 1 };
      assert.deepEqual(found(agent.told()), once);
      if (agent.subagentTold === undefined) return;
      const forSubagents = { ...once, work: 0, handingOver: 0, visuals: 0 };
      assert.deepEqual(found(yield* agent.subagentTold()), forSubagents);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it("leave a captain only what its own tools can do", () => {
    const capabilities = new Set(["orchestration", "captain"]);
    const rules = agentRules({ driver: "claudeAgent", capabilities, helper: false });
    assert.deepEqual(
      rules.map(({ section }) => section),
      ["handing_over"],
    );
  });

  it.effect("reach a Muse Code agent again after a compaction, which drops them", () =>
    Effect.gen(function* () {
      const agent = yield* muse;
      const send = yield* openThread("muse", agent);
      for (const request of ["First", COMPACTED, "Second", "Third"]) yield* send(request);
      assert.deepEqual(
        agent.told().map((text) => countOf([text], RULES.work)),
        [1, 0, 1, 0],
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
