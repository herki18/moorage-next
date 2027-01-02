import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2PromptSuggestion,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TextGenerators from "../../textGeneration/TextGenerators.ts";
import * as UsageLimitSources from "../../usage/UsageLimitSources.ts";
import * as OwnSuggestions from "./OwnSuggestions.ts";
import {
  buildSuggestionPrompt,
  readSuggestion,
  type SuggestionMessage,
} from "./suggestionPrompt.ts";

const THREAD = ThreadId.make("thread");
const claude = (instanceId: string, usedPercent: number) => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: "claudeAgent",
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated" },
  models: [],
  usageLimits: {
    checkedAt: "2027-01-01T00:00:00.000Z",
    windows: [{ id: "seven_day", kind: "weekly", label: "Weekly", usedPercent }],
  },
});
/** Long enough for the provider's own suggestion to be late, in steps so that each wait can begin. */
const aWhile = Effect.repeat(TestClock.adjust("2 seconds"), { times: 15 });
const on = (instanceId: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make(instanceId),
  model: "claude-haiku-5-5",
});

const start = Effect.fnUntraced(function* (options: {
  readonly accounts: ReadonlyArray<ReturnType<typeof claude>>;
  readonly fallbacks?: ReadonlyArray<ModelSelection>;
  readonly source?: "auto" | "moorage";
  readonly failing?: string;
}) {
  const asked: Array<string> = [];
  const events = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
  const native = yield* SubscriptionRef.make<OrchestrationV2PromptSuggestion>(null);
  const run = {
    id: RunId.make("run-1"),
    ordinal: 1,
    status: "completed",
    completedAt: DateTime.makeUnsafe(0),
  };
  const records = () => ({
    thread: {
      id: THREAD,
      title: "Fix the login",
      projectId: "project",
      providerInstanceId: "own",
      archivedAt: null,
      deletedAt: null,
      lineage: { relationshipToParent: null },
    },
    runs: [{ ...run, userMessageId: "m1", startedAt: null }],
    messages: [
      { id: "m1", ...person("fix the login"), streaming: false },
      { id: "m2", ...agent("Fixed. Should I commit it?"), streaming: false },
    ],
    runtimeRequests: [],
  });
  const fake = <Service>(value: unknown) => value as Service;
  const context = yield* Layer.build(
    OwnSuggestions.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeServices.layer,
          ServerConfig.layerTest(process.cwd(), { prefix: "moorage-suggestions-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
          ServerSettings.layerTest({
            providerInstances: Object.fromEntries(
              options.accounts.map(({ instanceId }) => [
                instanceId,
                { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
              ]),
            ),
            promptSuggestionSource: options.source ?? "auto",
            promptSuggestionFallbacks: options.fallbacks ?? [],
          }),
          Layer.succeed(
            Orchestrator.OrchestratorV2,
            fake({ streamReactorEvents: () => Stream.fromPubSub(events) }),
          ),
          Layer.succeed(
            ProjectionStore.ProjectionStoreV2,
            fake({ getThreadRecords: () => Effect.sync(records) }),
          ),
          Layer.succeed(
            ProviderSessionManager.ProviderSessionManagerV2,
            fake({ subscribePromptSuggestion: () => SubscriptionRef.changes(native) }),
          ),
          Layer.succeed(ProjectService.ProjectService, fake({ getById: () => Effect.succeedNone })),
          Layer.succeed(
            ProviderRegistry.ProviderRegistry,
            fake({ getProviders: Effect.succeed(options.accounts) }),
          ),
          Layer.succeed(
            ProviderInstanceRegistry.ProviderInstanceRegistry,
            fake({
              getInstance: (instanceId: string) =>
                Effect.succeed({
                  textGeneration: {
                    generateTranscriptionPostProcessing: () =>
                      Effect.suspend(() => {
                        asked.push(instanceId);
                        return instanceId === options.failing
                          ? Effect.fail(
                              new TextGenerationError({
                                operation: "generateTranscriptionPostProcessing",
                                detail: "refused",
                              }),
                            )
                          : Effect.succeed({ transcription: `yes, says ${instanceId}` });
                      }),
                  },
                }),
            }),
          ),
          Layer.succeed(
            ProviderInstallationGate.ProviderInstallationGate,
            fake({ execute: (_: string, effect: Effect.Effect<unknown>) => effect }),
          ),
          Layer.succeed(TextGenerators.TextGenerators, fake({ runner: () => Effect.undefined })),
          Layer.succeed(UsageLimitSources.UsageLimitSources, fake({ current: Effect.succeed([]) })),
        ),
      ),
    ),
  );
  const shown: Array<string | null> = [];
  const open = OwnSuggestions.OwnSuggestions.pipe(
    Effect.flatMap((service) =>
      service
        .subscribe(THREAD)
        .pipe(Stream.runForEach((next) => Effect.sync(() => void shown.push(next?.text ?? null)))),
    ),
    Effect.provide(context),
    Effect.forkScoped,
  );
  /** The thread's next turn, reported as the projection reports it. */
  const nextTurn = (status: "running" | "completed") =>
    Effect.gen(function* () {
      if (status === "running") run.ordinal += 1;
      run.id = RunId.make(`run-${run.ordinal}`);
      run.status = status;
      run.completedAt = yield* DateTime.now;
      yield* PubSub.publish(events, {
        type: "run.updated",
        threadId: THREAD,
        payload: { ...run },
      } as unknown as OrchestrationV2DomainEvent);
      yield* TestClock.adjust("1 millis");
    });
  yield* TestClock.adjust("1 millis");
  return { asked, shown, native, run, open, nextTurn };
});

const said =
  (role: "user" | "assistant", createdBy: "user" | "agent", source: "web" | "server") =>
  (text: string): SuggestionMessage => ({
    role,
    text,
    runId: null,
    createdBy,
    creationSource: source,
  });
const person = said("user", "user", "web");
const agent = said("assistant", "agent", "server");
const notice = said("user", "agent", "server");

it.effect("leaves a turn to the provider first, and asks a model once where it sent nothing", () =>
  Effect.gen(function* () {
    const { asked, shown, native, run, open, nextTurn } = yield* start({
      accounts: [claude("own", 10)],
    });
    yield* nextTurn("running");
    yield* nextTurn("completed");
    yield* aWhile;
    // No app shows the thread yet.
    expect(asked).toEqual([]);

    yield* open;
    yield* aWhile;
    expect(asked).toEqual(["own"]);
    expect(shown.at(-1)).toBe("yes, says own");

    // The turn is reported again, and a second app opens the thread.
    yield* nextTurn("completed");
    yield* open;
    yield* aWhile;
    expect(asked).toEqual(["own"]);

    yield* nextTurn("running");
    expect(shown.at(-1)).toBeNull();
    yield* nextTurn("completed");
    yield* SubscriptionRef.set(native, { runId: run.id, text: "theirs" });
    yield* aWhile;
    expect(asked).toEqual(["own"]);
    expect(shown.at(-1)).toBe("theirs");
  }).pipe(Effect.scoped),
);

it.effect("sends the conversation to no account but the thread's own and the chosen ones", () =>
  Effect.gen(function* () {
    const accounts = [claude("own", 85), claude("second", 10), claude("third", 10)];
    const alone = yield* start({ accounts });
    yield* alone.open;
    yield* aWhile;
    expect(alone.asked).toEqual([]);

    const chosen = yield* start({
      accounts,
      fallbacks: [on("gone"), on("second"), on("third")],
      failing: "second",
      source: "moorage",
    });
    yield* chosen.open;
    yield* aWhile;
    expect(chosen.asked).toEqual(["second", "third"]);
    expect(chosen.shown.at(-1)).toBe("yes, says third");

    // The one that failed rests.
    yield* chosen.nextTurn("running");
    yield* chosen.nextTurn("completed");
    yield* aWhile;
    expect(chosen.asked).toEqual(["second", "third", "third"]);
  }).pipe(Effect.scoped),
);

it("keeps the question at the end of a long answer, and tells notices from the person", () => {
  const prompt = buildSuggestionPrompt({
    messages: [
      person("fix the login"),
      agent("Working on it."),
      agent(`Done. ${"detail ".repeat(3_000)}Should I commit it?`),
      notice(`Delegated task "Check" [completed]`),
      agent("The check passed. Should I merge it?"),
    ],
    projectTitle: undefined,
    threadTitle: "Login",
  })!;
  expect(prompt).toContain("Should I commit it?");
  expect(prompt).not.toContain("Working on it.");
  expect(prompt).toContain(`NOTICE (sent by the app, not the person): Delegated task "Check"`);
  expect(prompt.length).toBeLessThan(4_000);
  expect(
    buildSuggestionPrompt({
      messages: [agent("Done."), person("thanks")],
      projectTitle: undefined,
      threadTitle: "Login",
    }),
  ).toBeNull();
});

it("offers a reply as the person's words, or not at all", () => {
  expect(readSuggestion(`"yes, merge it"`, undefined)).toBe("yes, merge it");
  expect(readSuggestion("yes, build it</transcription>\n</invoke>", undefined)).toBe(
    "yes, build it",
  );
  expect(readSuggestion("none of them, start over", undefined)).toBe("none of them, start over");
  for (const reply of ["NONE", "", "…", "Would you like me to merge it?", "a\nb", "Merge it"]) {
    expect(readSuggestion(reply, "merge it")).toBeNull();
  }
});
