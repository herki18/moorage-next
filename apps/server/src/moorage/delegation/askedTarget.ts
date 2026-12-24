import { EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpTarget,
} from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { accountUsageReader } from "@t3tools/shared/moorageAccountUsage";
import {
  type AccountChoice,
  anyAccountDriver,
  pickAnyAccount,
} from "@t3tools/shared/moorageAnyAccount";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { UsageLimitSources } from "../../usage/UsageLimitSources.ts";

const HERE = EnvironmentId.make("here");
/** Long enough for a provider to answer, short enough not to hold up the agent's call. */
const LIMITS_TIMEOUT = "4 seconds";
const REMEMBERED_REQUESTS = 200;

const refuse = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

function usedUp(driver: string, model: string | undefined, backFirst: AccountChoice | null) {
  const back =
    backFirst === null
      ? ""
      : ` ${backFirst.usage?.account.label ?? backFirst.instanceId} is back first, at ${backFirst.usage?.tightest?.resetsAt}.`;
  return refuse(
    "provider_unavailable",
    `Every ${driver} account is used up${model === undefined ? "" : ` for ${model}`}, so nothing was started.${back} Tell the user; start no substitute.`,
  );
}

/**
 * A message writes the effort as `effort:high` whatever the provider calls it, and an agent copies
 * that. Puts it under the model's own option.
 */
function withOwnEffortOption(target: OrchestratorMcpTarget, provider: ServerProvider | undefined) {
  const model = provider?.models.find(
    ({ slug, aliases }) => slug === target.model || aliases?.includes(target.model ?? ""),
  );
  const descriptors = model?.capabilities?.optionDescriptors ?? [];
  if (descriptors.some(({ id }) => id === "effort")) return target;
  const own = descriptors.find(
    (descriptor) =>
      descriptor.type === "select" &&
      (descriptor.role === "reasoning" ||
        /reason|think|thought|effort|variant/i.test(descriptor.id)),
  );
  if (!own || !target.options) return target;
  return {
    ...target,
    options: target.options.map((option) =>
      option.id === "effort" ? { ...option, id: own.id } : option,
    ),
  };
}

/**
 * Turns a target as a user's message writes it into one the orchestrator runs: any account of a
 * provider (`any-claudeAgent`) becomes a real one, and the effort goes under the model's own option.
 * A request's helpers start in parallel, before any of them shows in the thread, so what each
 * account was given is remembered here to spread them evenly.
 */
export const makeAskedTarget = (deps: {
  readonly loadProviders: Effect.Effect<ReadonlyArray<ServerProvider>>;
  readonly refreshLimits: Effect.Effect<unknown>;
  /** With the models the working folder adds. */
  readonly inFolder: (
    providers: ReadonlyArray<ServerProvider>,
    cwd: string | undefined,
  ) => ReadonlyArray<ServerProvider>;
  readonly canRun: (provider: ServerProvider, projectId: ProjectId) => Effect.Effect<boolean>;
  readonly hasModel: (provider: ServerProvider, model: string) => boolean;
}) => {
  const givenByRequest = new Map<string, Map<string, ProviderInstanceId>>();

  const givenFor = (request: string) => {
    const known = givenByRequest.get(request);
    if (known) return known;
    const [oldest] = givenByRequest.keys();
    if (givenByRequest.size >= REMEMBERED_REQUESTS && oldest !== undefined) {
      givenByRequest.delete(oldest);
    }
    const given = new Map<string, ProviderInstanceId>();
    givenByRequest.set(request, given);
    return given;
  };

  const onRealAccount = Effect.fn("moorage.onRealAccount")(function* (input: {
    readonly target: OrchestratorMcpTarget;
    readonly parent: {
      readonly thread: { readonly projectId: ProjectId; readonly modelSelection: ModelSelection };
    };
    readonly cwd: string | undefined;
    /** The turn that asks; its helpers are spread together. */
    readonly request: string;
    /** This one helper, so that a repeated call keeps its account. */
    readonly helper: string;
    /** A repeat of a call that already started its helper: it runs nothing new. */
    readonly isReplay: boolean;
  }) {
    const { target, parent } = input;
    const named = target.providerInstanceId;
    if (named === undefined || anyAccountDriver(named, yield* deps.loadProviders) === null) {
      return target;
    }
    const given = givenFor(input.request);
    const before = given.get(input.helper);
    if (before !== undefined) return { ...target, providerInstanceId: before };
    if (!input.isReplay) {
      yield* deps.refreshLimits.pipe(Effect.timeoutOption(LIMITS_TIMEOUT));
    }
    const providers = deps.inFolder(yield* deps.loadProviders, input.cwd);
    const driver = anyAccountDriver(named, providers);
    const { model } = target;
    const candidates = yield* Effect.filter(
      providers.filter(
        (provider) =>
          provider.driver === driver && (model === undefined || deps.hasModel(provider, model)),
      ),
      (provider) => deps.canRun(provider, parent.thread.projectId),
    );
    if (candidates.length === 0) {
      return yield* refuse(
        "provider_unavailable",
        `No ${driver} account can run ${model ?? "a child task"} here. Tell the user; start no substitute.`,
      );
    }
    const sources = yield* Effect.serviceOption(UsageLimitSources);
    const usageLimitSources = Option.isSome(sources) ? yield* sources.value.current : [];
    const now = yield* Clock.currentTimeMillis;
    const read = accountUsageReader({
      presentations: new Map([
        [
          HERE,
          { entry: { target: { label: "" } }, serverConfig: { providers, usageLimitSources } },
        ],
      ]),
      environmentId: HERE,
      now,
    });
    const counts = new Map<ProviderInstanceId, number>();
    for (const instanceId of given.values()) {
      counts.set(instanceId, (counts.get(instanceId) ?? 0) + 1);
    }
    const pick = pickAnyAccount({
      choices: candidates.map(({ instanceId }) => ({
        instanceId,
        usage: read(instanceId, model ?? null),
      })),
      own: parent.thread.modelSelection.instanceId,
      given: counts,
    });
    const picked = pick.instanceId ?? (input.isReplay ? candidates[0]!.instanceId : null);
    if (picked === null)
      return yield* usedUp(driver!, model, "backFirst" in pick ? pick.backFirst : null);
    given.set(input.helper, picked);
    return { ...target, providerInstanceId: picked };
  });

  return Effect.fn("moorage.askedTarget")(function* (
    input: Omit<Parameters<typeof onRealAccount>[0], "target"> & {
      readonly target: OrchestratorMcpTarget | undefined;
    },
  ) {
    if (input.target === undefined) return undefined;
    const target = yield* onRealAccount({ ...input, target: input.target });
    const providers = deps.inFolder(yield* deps.loadProviders, input.cwd);
    return withOwnEffortOption(
      target,
      providers.find(({ instanceId }) => instanceId === target.providerInstanceId),
    );
  });
};
