import { EnvironmentId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_MODEL_BY_PROVIDER,
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
} from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isCompactionCommandMessage,
  isDelegatedAppThread,
  type OrchestrationV2PromptSuggestion,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  isProviderAvailable,
  isProviderTextGenerationCapable,
  type ServerProvider,
} from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings as ServerSettingsValues,
} from "@t3tools/contracts/settings";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import { accountUsageReader } from "@t3tools/shared/moorageAccountUsage";
import { causeErrorTag } from "@t3tools/shared/observability";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../../config.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import { forkParked } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TextGenerators from "../../textGeneration/TextGenerators.ts";
import * as UsageLimitSources from "../../usage/UsageLimitSources.ts";
import { buildSuggestionPrompt, isPersonsMessage, readSuggestion } from "./suggestionPrompt.ts";

const HERE = EnvironmentId.make("here");
/** Providers that send a suggestion of their own. The slowest of 262 measured took 6.6 seconds. */
const SUGGESTS_ITSELF: ReadonlySet<string> = new Set(["claudeAgent", "codex", "pi"]);
const PROVIDERS_OWN_WAIT_MS = 8_000;
/** An update for the agent often starts the next turn right after this one. */
const SETTLE_MS = 1_000;
const CALL_TIMEOUT = "30 seconds";
const MAX_CALLS = 2;
const REST_MS = 15 * 60_000;
const RECENT_MESSAGES = 120;
const MAX_KEPT = 256;
const ACTIVE = ["preparing", "queued", "starting", "running", "waiting"] as const;

interface Kept {
  readonly runId: RunId;
  readonly ordinal: number;
  /** Null when the model had nothing to suggest, so that it isn't asked again. */
  readonly text: string | null;
}

/**
 * Suggests the next prompt with a small model call of Moorage's own, where the provider's agent
 * sends none, or always when the person chose so. It works only for a thread that an app shows, for
 * one thread at a time, and sends its text to no account but the thread's and those chosen for it.
 */
export class OwnSuggestions extends Context.Service<
  OwnSuggestions,
  {
    /** The provider's own suggestions with ours in between. Listening is what makes us look. */
    readonly subscribe: (threadId: ThreadId) => Stream.Stream<OrchestrationV2PromptSuggestion>;
  }
>()("t3/moorage/suggestions/OwnSuggestions") {}

/** The least thinking the model offers, under the name its provider has for it. */
function withLeastThinking(
  selection: ModelSelection,
  provider: ServerProvider | undefined,
): ModelSelection {
  const low = provider?.models
    .find(({ slug }) => slug === selection.model)
    ?.capabilities?.optionDescriptors?.find(
      (descriptor) =>
        descriptor.type === "select" &&
        (descriptor.role === "reasoning" || /effort|thought|reason/iu.test(descriptor.id)) &&
        descriptor.options.some(({ id }) => id === "low"),
    );
  return low === undefined ? selection : { ...selection, options: [{ id: low.id, value: "low" }] };
}

const canWrite = (
  provider: ServerProvider | undefined,
  model: string,
): provider is ServerProvider =>
  provider !== undefined &&
  provider.enabled &&
  provider.installed &&
  provider.status !== "error" &&
  provider.auth.status !== "unauthenticated" &&
  isProviderAvailable(provider) &&
  isProviderTextGenerationCapable(provider) &&
  provider.models.find(({ slug }) => slug === model)?.supportsTextGeneration !== false;

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const projects = yield* ProjectService.ProjectService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const textGenerators = yield* TextGenerators.TextGenerators;
  const usageLimitSources = yield* UsageLimitSources.UsageLimitSources;
  const serverSettings = yield* ServerSettings.ServerSettingsService;

  // Claude Code keeps an entry for each folder it runs in, and an empty one holds no instructions.
  const cwd = path.join(config.providerStatusCacheDir, "suggestions");
  yield* fileSystem
    .makeDirectory(cwd, { recursive: true })
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("moorage: no folder to suggest in", { cause }),
      ),
    );

  const kept = yield* SubscriptionRef.make<ReadonlyMap<ThreadId, Kept>>(new Map());
  const viewers = new Map<ThreadId, number>();
  /** The run each thread's job is about. */
  const working = new Map<ThreadId, RunId>();
  /** Accounts that failed, and when to ask them again. */
  const resting = new Map<ProviderInstanceId, number>();
  const jobs = yield* FiberMap.make<ThreadId>();
  const oneAtATime = yield* Semaphore.make(1);

  const keep = (threadId: ThreadId, suggestion: Kept) =>
    SubscriptionRef.update(kept, (current) => {
      const next = new Map(current);
      next.delete(threadId);
      next.set(threadId, suggestion);
      const [oldest] = next.keys();
      if (next.size > MAX_KEPT && oldest !== undefined) next.delete(oldest);
      return next;
    });

  /** The thread and its last answer, or null while there is nothing to suggest after. */
  const readAnswer = Effect.fn("OwnSuggestions.readAnswer")(function* (threadId: ThreadId) {
    const { thread, runs, messages, runtimeRequests } = yield* projections.getThreadRecords(
      threadId,
      ["runs", "messages", "runtimeRequests"],
      {
        runStatuses: [...ACTIVE, "rolled_back"],
        includeLatestExecutedRun: true,
        messageRoles: ["user", "assistant"],
        recentMessageLimit: RECENT_MESSAGES,
        runtimeRequestStatuses: ["pending"],
      },
    );
    const undone = new Set(
      runs.flatMap(({ id, status }) => (status === "rolled_back" ? [id] : [])),
    );
    const run = latestExecutedRun(runs.filter(({ id }) => !undone.has(id)));
    if (
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      isDelegatedAppThread(thread) ||
      // A captain speaks through a tool, so what its turns say is not what the person read.
      thread.captain != null ||
      runtimeRequests.length > 0 ||
      runs.some(({ status }) => ACTIVE.some((active) => active === status)) ||
      run?.status !== "completed"
    ) {
      return null;
    }
    const shown = messages.filter(
      ({ runId, streaming }) => !streaming && (runId === null || !undone.has(runId)),
    );
    const asked = shown.find(({ id }) => id === run.userMessageId);
    return asked !== undefined && isCompactionCommandMessage(asked)
      ? null
      : { thread, run, messages: shown };
  });
  type Answer = NonNullable<Effect.Success<ReturnType<typeof readAnswer>>>;

  const providersOwn = (threadId: ThreadId, runId: RunId) =>
    providerSessions.subscribePromptSuggestion(threadId).pipe(
      Stream.runHead,
      Effect.map((head) => Option.getOrNull(head)?.runId === runId),
    );

  const callModel = Effect.fn("OwnSuggestions.callModel")(function* (
    selection: ModelSelection,
    prompt: string,
  ) {
    const generator = yield* textGenerators.runner(selection.instanceId);
    const writer =
      generator === undefined
        ? (yield* instances.getInstance(selection.instanceId))?.textGeneration
        : TextGenerationOperations.fromRunner("TextGenerator", generator);
    if (writer === undefined) return "";
    // The one call every provider has that turns a prompt into a text, so none needs a line of ours.
    const answer = writer.generateTranscriptionPostProcessing({
      cwd,
      prompt,
      modelSelection: selection,
    });
    return (yield* installationGate.execute(selection.instanceId, answer)).transcription;
  });

  const ask = Effect.fn("OwnSuggestions.ask")(function* (
    { thread, run, messages }: Answer,
    settings: ServerSettingsValues,
  ) {
    const project = yield* projects
      .getById(thread.projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    const prompt = buildSuggestionPrompt({
      messages,
      projectTitle: Option.getOrUndefined(project)?.title,
      threadTitle: thread.title,
    });
    if (prompt === null) return;
    const providers = yield* providerRegistry.getProviders;
    const now = yield* Clock.currentTimeMillis;
    const usageOf = accountUsageReader({
      presentations: new Map([
        [
          HERE,
          {
            entry: { target: { label: "" } },
            serverConfig: { providers, usageLimitSources: yield* usageLimitSources.current },
          },
        ],
      ]),
      environmentId: HERE,
      now,
    });
    const own = providers.find(({ instanceId }) => instanceId === thread.providerInstanceId);
    const small =
      own &&
      (DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[own.driver] ??
        DEFAULT_MODEL_BY_PROVIDER[own.driver]);
    const candidates = [
      ...(own && small
        ? [withLeastThinking({ instanceId: own.instanceId, model: small }, own)]
        : []),
      ...settings.promptSuggestionFallbacks.map((fallback) =>
        withLeastThinking(
          fallback,
          providers.find(({ instanceId }) => instanceId === fallback.instanceId),
        ),
      ),
    ];
    let calls = 0;
    for (const selection of candidates) {
      const { instanceId, model } = selection;
      if (calls >= MAX_CALLS || (resting.get(instanceId) ?? 0) > now) continue;
      const provider = providers.find((candidate) => candidate.instanceId === instanceId);
      // A text generator is no provider and reports no limits.
      const isGenerator = Object.hasOwn(settings.textGenerators, instanceId);
      if (
        !isGenerator &&
        (!canWrite(provider, model) ||
          !resolveProjectProviderInstanceEnabled(settings, thread.projectId, instanceId) ||
          (usageOf(instanceId, model)?.level ?? "ok") !== "ok")
      ) {
        continue;
      }
      calls += 1;
      const reply = yield* callModel(selection, prompt).pipe(
        Effect.timeoutOption(CALL_TIMEOUT),
        Effect.exit,
      );
      if (Exit.isSuccess(reply) && Option.isSome(reply.value)) {
        const lastOwn = messages.findLast(isPersonsMessage)?.text;
        const text = readSuggestion(reply.value.value, lastOwn);
        yield* keep(thread.id, { runId: run.id, ordinal: run.ordinal, text });
        return;
      }
      if (Exit.isFailure(reply) && Cause.hasInterruptsOnly(reply.cause)) return yield* reply;
      resting.set(instanceId, now + REST_MS);
      // A provider's error can hold what it was sent, so only its kind is logged.
      yield* Effect.logWarning("moorage: an account wrote no suggestion and rests for a while", {
        instanceId,
        model,
        error: Exit.isFailure(reply) ? causeErrorTag(reply.cause) : "timeout",
      });
      // Another try would come too late to be of use.
      if (Exit.isSuccess(reply)) return;
    }
  });

  /** Gives the provider its time first, then asks a model. */
  const suggestAfter = Effect.fn("OwnSuggestions.suggestAfter")(function* (
    answer: Answer,
    settings: ServerSettingsValues,
  ) {
    const { thread, run } = answer;
    const auto = settings.promptSuggestionSource === "auto";
    const driver = (yield* providerRegistry.getProviders).find(
      ({ instanceId }) => instanceId === thread.providerInstanceId,
    )?.driver;
    const waits = auto && driver !== undefined && SUGGESTS_ITSELF.has(driver);
    const since =
      run.completedAt === null
        ? 0
        : (yield* Clock.currentTimeMillis) - DateTime.toEpochMillis(run.completedAt);
    const wait = (waits ? PROVIDERS_OWN_WAIT_MS : SETTLE_MS) - since;
    if (wait > 0) yield* Effect.sleep(Duration.millis(wait));
    if (auto && (yield* providersOwn(thread.id, run.id))) return;
    yield* oneAtATime.withPermit(ask(answer, settings));
  });

  const suggest = Effect.fn("OwnSuggestions.suggest")(
    function* (threadId: ThreadId) {
      const settings = yield* serverSettings.getSettings;
      if (!settings.promptSuggestionsEnabled) return;
      const answer = yield* readAnswer(threadId);
      const runId = answer?.run.id;
      if (!answer || (yield* SubscriptionRef.get(kept)).get(threadId)?.runId === runId) return;
      yield* Effect.acquireUseRelease(
        Effect.sync(() => working.set(threadId, answer.run.id)),
        () => suggestAfter(answer, settings),
        // A newer answer's job can have begun by the time this one is interrupted.
        () =>
          Effect.sync(() => {
            if (working.get(threadId) === runId) working.delete(threadId);
          }),
      );
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logWarning("moorage: no suggestion", {
                threadId,
                error: causeErrorTag(cause),
              }),
        ),
      ),
  );

  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("lifecycle"), (event) => {
      if (event.type !== "run.updated" && event.type !== "run.created") return Effect.void;
      const { threadId, payload: run } = event;
      const dropOlder = SubscriptionRef.update(kept, (current) => {
        const suggestion = current.get(threadId);
        if (
          suggestion === undefined ||
          (suggestion.runId === run.id
            ? run.status === "completed"
            : suggestion.ordinal > run.ordinal)
        ) {
          return current;
        }
        const next = new Map(current);
        next.delete(threadId);
        return next;
      });
      // The same run is reported again, for example once its checkpoint is there.
      const sameRun = working.get(threadId) === run.id;
      const next = !viewers.has(threadId)
        ? Effect.void
        : run.status === "completed"
          ? FiberMap.run(jobs, threadId, suggest(threadId), { onlyIfMissing: sameRun })
          : FiberMap.remove(jobs, threadId);
      return Effect.andThen(dropOlder, next);
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("moorage: suggestions stopped", { cause })),
    ),
  );

  const subscribe = (threadId: ThreadId) =>
    Stream.unwrap(
      Effect.acquireRelease(
        Effect.sync(() => viewers.set(threadId, (viewers.get(threadId) ?? 0) + 1)),
        () =>
          Effect.suspend(() => {
            const left = (viewers.get(threadId) ?? 1) - 1;
            if (left > 0) {
              viewers.set(threadId, left);
              return Effect.void;
            }
            viewers.delete(threadId);
            return FiberMap.remove(jobs, threadId);
          }),
      ).pipe(
        Effect.andThen(FiberMap.run(jobs, threadId, suggest(threadId), { onlyIfMissing: true })),
        Effect.as(
          Stream.zipLatestWith(
            providerSessions.subscribePromptSuggestion(threadId),
            SubscriptionRef.changes(kept).pipe(
              Stream.map((current) => current.get(threadId)),
              Stream.changes,
            ),
            (theirs, ours): OrchestrationV2PromptSuggestion =>
              ours?.text ? { runId: ours.runId, text: ours.text } : theirs,
          ).pipe(Stream.changes),
        ),
      ),
    );

  return OwnSuggestions.of({ subscribe });
});

export const layer = Layer.effect(OwnSuggestions, make);

/** What an app that shows a thread gets; only the provider's own on a server without this service. */
export const makeSubscribe = Effect.gen(function* () {
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const own = yield* Effect.serviceOption(OwnSuggestions);
  return (threadId: ThreadId) =>
    Option.isSome(own)
      ? own.value.subscribe(threadId)
      : providerSessions.subscribePromptSuggestion(threadId);
});
