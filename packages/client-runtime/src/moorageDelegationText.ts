import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { type ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import { copySorted } from "@t3tools/shared/Array";
import {
  type AccountUsageLevel,
  accountUsageForModel,
  accountUsageReader,
} from "@t3tools/shared/moorageAccountUsage";
import { limitName } from "@t3tools/shared/moorageAccountUsageCopy";
import { accountHasRoom, anyAccountDriver, anyAccountId } from "@t3tools/shared/moorageAnyAccount";
import {
  type LimitPresentations,
  remainingPercent,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import { formatDuration, formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { type M as MessageResolver, msg } from "gt-i18n";

import {
  type DelegateAccount,
  type DelegateAccountTarget,
  delegateAccountTargets,
  delegateEfforts,
  type DelegateMatch,
  type Delegation,
  formatDelegation,
  matchDelegateTargets,
  mentionsOutsideCodeBlocks,
  parseDelegation,
} from "./moorageDelegation.ts";
import type { DelegationHelper, DelegationResult } from "./moorageDelegationRuns.ts";
import { getProviderClient, resolveModelShortName } from "./providerClients.ts";
import {
  isProviderSnapshotPickerReady,
  resolveProviderInstanceDisplayName,
} from "./state/providerInstanceDisplay.ts";
import { formatSubagentDisplayTitle } from "./state/subagentDisplay.ts";

export const DELEGATE_DESCRIPTION = msg("Hand part of the work to subagents");
export const DELEGATE_NO_MATCH = msg(
  "Nothing matches. Type how many, then a model, an account or an effort, like 5 opus high.",
);
export const DELEGATE_UNFINISHED = msg("Choose who does the work after /delegate, or remove it.");

type NamedModel = Pick<ServerProviderModel, "name" | "shortName" | "subProvider">;

function withoutQualifier(name: string, qualifier: string | undefined) {
  const trimmed = qualifier?.trim();
  if (!trimmed) return name;
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return name.replace(new RegExp(`^${escaped}(?:\\s*[.:/-]\\s*|\\s+)`, "iu"), "").trim() || name;
}

/** The model's short name, unless it would run into the count, as in "5 × 6.2 Sol". */
export function delegateModelLabel(model: NamedModel, driver: ProviderDriverKind | undefined) {
  const short = resolveModelShortName(model, driver) ?? model.name;
  return withoutQualifier(/^\d/u.test(short) ? model.name : short, model.subProvider);
}

type Named = Pick<DelegateAccountTarget, "modelLabel" | "accountName" | "providerName" | "efforts">;

const effortLabel = ({ efforts }: Pick<Named, "efforts">, effort: string) =>
  efforts.find(({ id }) => id === effort)?.label ?? effort;

/** How a delegation is written on screen: "5 × Opus 5.6 · High". */
export const delegationTitle = (
  { count, effort }: Pick<Delegation, "count" | "effort">,
  named: Pick<Named, "modelLabel" | "efforts">,
) =>
  [`${count} × ${named.modelLabel}`, effort === null ? null : effortLabel(named, effort)]
    .filter(Boolean)
    .join(" · ");

export const delegationAccount = (
  { accountName, providerName }: Pick<Named, "accountName" | "providerName">,
  resolve: MessageResolver,
) => accountName ?? resolve(msg`any ${{ provider: providerName }} account`);

/** Why a choice is where it is in the list. Apart from the account, whose end must stay readable. */
export const delegateChoiceNote = (
  { target, usedBefore }: Pick<DelegateMatch<DelegateAccountTarget>, "target" | "usedBefore">,
  resolve: MessageResolver,
) =>
  [
    target.isOwn ? resolve(msg("this thread's account")) : null,
    usedBefore ? resolve(msg("used last")) : null,
  ]
    .filter(Boolean)
    .join(" · ");

/** How much room a choice has, for a client that draws it as one piece of text. */
function delegateRoomText(
  { usage, room, isOut }: Pick<DelegateAccountTarget, "usage" | "room" | "isOut">,
  options: { readonly now: number; readonly showUsed: boolean; readonly resolve: MessageResolver },
): { readonly text: string; readonly level: AccountUsageLevel } | null {
  const { now, showUsed, resolve } = options;
  const window = usage?.tightest;
  if (usage && window) {
    const resets = usage.level === "out" ? formatResetsIn(window, now, resolve) : null;
    if (resets) return { text: resets, level: "out" };
    const left = remainingPercent(window);
    const limit = limitName(window, resolve);
    return {
      text: showUsed
        ? resolve(msg`${{ limit }} ${{ used: usageLimitDisplayPercent(left, true) }}% used`)
        : resolve(msg`${{ limit }} ${{ remaining: left }}%`),
      level: usage.level,
    };
  }
  if (!room) return null;
  if (isOut) return { text: resolve(msg("All used up")), level: "out" };
  if (room.open === 0) return { text: resolve(msg("All nearly used up")), level: "low" };
  return {
    text: resolve(msg`${{ open: room.open }} of ${{ total: room.total }} have room`),
    level: "ok",
  };
}

/** Whether an account can be given work at all, whatever room it has. */
const canTakeWork = (provider: ServerProvider) =>
  provider.enabled &&
  provider.availability !== "unavailable" &&
  isProviderSnapshotPickerReady(provider);

/** Accounts and models by the names the app shows, for ids as messages and subagents hold them. */
export function delegationNames(
  providers: ReadonlyArray<ServerProvider>,
  nameOf: (provider: ServerProvider) => string = resolveProviderInstanceDisplayName,
) {
  const accountOf = (instanceId: string) =>
    providers.find((provider) => provider.instanceId === instanceId);
  const anyDriver = (instanceId: string) => anyAccountDriver(instanceId, providers);
  const driverOf = (instanceId: string) =>
    anyDriver(instanceId) ?? accountOf(instanceId)?.driver ?? null;
  const accountName = (instanceId: string) => {
    const account = accountOf(instanceId);
    return account ? nameOf(account) : instanceId;
  };
  const model = (instanceId: string, slug: string | null) => {
    const driver = driverOf(instanceId);
    const own = accountOf(instanceId)?.models ?? [];
    const others = providers.filter((provider) => provider.driver === driver);
    const found = [...own, ...others.flatMap((provider) => provider.models)].find(
      (candidate) => candidate.slug === slug,
    );
    return found ? { ...found, label: delegateModelLabel(found, driver ?? undefined) } : null;
  };
  return {
    anyDriver,
    driverOf,
    accountName,
    accountOf,
    /** The accounts of a provider that could run a model. */
    accountsFor: (driver: ProviderDriverKind, slug: string) =>
      providers.filter(
        (provider) =>
          provider.driver === driver &&
          canTakeWork(provider) &&
          provider.models.some((candidate) => candidate.slug === slug),
      ),
    modelLabel: (instanceId: string, slug: string | null) =>
      model(instanceId, slug)?.label ?? slug ?? "",
    /** Null when the account or its model is not there any more. */
    target: (delegation: Pick<Delegation, "instanceId" | "model">) => {
      const driver = driverOf(delegation.instanceId);
      const found = model(delegation.instanceId, delegation.model);
      if (driver === null || !found) return null;
      const isAny = anyDriver(delegation.instanceId) !== null;
      return {
        driver,
        modelLabel: found.label,
        accountName: isAny ? null : accountName(delegation.instanceId),
        providerName: getProviderClient(driver)?.label ?? driver,
        ...delegateEfforts(found),
      };
    },
  };
}

export type DelegationNames = ReturnType<typeof delegationNames>;

export interface DelegationChip {
  readonly source: string;
  readonly title: string;
  /** Null for any account of the provider. */
  readonly accountName: string | null;
  readonly providerName: string;
  readonly driver: ProviderDriverKind;
  readonly iconUrl: string | undefined;
}

/** The delegations among a message's model mentions, for the phones, which draw a chip as text. */
export function delegationChips(
  providers: ReadonlyArray<ServerProvider>,
  sources: Iterable<string>,
): ReadonlyArray<DelegationChip> {
  const names = delegationNames(providers);
  return [...sources].flatMap((source) => {
    const delegation = parseDelegation(source);
    const target = delegation && names.target(delegation);
    if (!target) return [];
    const { accountName, providerName, driver } = target;
    return {
      source,
      title: delegationTitle(delegation, target),
      accountName,
      providerName,
      driver,
      iconUrl: providers.find((provider) => provider.driver === driver)?.iconUrl,
    };
  });
}

/** One label with the account in it, because a phone's chip opens no card that would say it. */
export const delegationChipLabel = (
  chip: Pick<DelegationChip, "title" | "accountName" | "providerName">,
  resolve: MessageResolver,
) => `${chip.title} · ${delegationAccount(chip, resolve)}`;

/** A row of the list after `/delegate`, ready to draw. */
export interface DelegateChoice {
  readonly id: string;
  readonly delegation: Delegation;
  readonly label: string;
  readonly account: string;
  /** Empty when there is nothing to say. */
  readonly note: string;
  readonly room: ReturnType<typeof delegateRoomText>;
  readonly driver: ProviderDriverKind;
  readonly iconUrl: string | undefined;
}

const MAX_CHOICES = 60;

/** The list after `/delegate` for a client whose model options are the phones' own. */
export function delegateChoices(input: {
  readonly query: string;
  readonly providers: ReadonlyArray<ServerProvider>;
  /** The models the client's picker offers, in its order. */
  readonly options: ReadonlyArray<{ readonly instanceId: string; readonly model: string }>;
  readonly own: ProviderInstanceId | null;
  readonly usage: ReturnType<typeof accountUsageReader>;
  readonly now: number;
  readonly showUsed: boolean;
  readonly recent: ReadonlyArray<Delegation>;
  readonly resolve: MessageResolver;
}): ReadonlyArray<DelegateChoice> {
  const { providers, options, own, now, showUsed, resolve } = input;
  const ownDriver = providers.find(({ instanceId }) => instanceId === own)?.driver;
  // Work goes to the thread's own provider most often.
  const accounts = copySorted(
    providers.filter(canTakeWork),
    (left, right) => Number(right.driver === ownDriver) - Number(left.driver === ownDriver),
  ).map((provider): DelegateAccount => {
    const usage = input.usage(provider.instanceId, null);
    return {
      instanceId: provider.instanceId,
      driverKind: provider.driver,
      name: resolveProviderInstanceDisplayName(provider),
      providerName: getProviderClient(provider.driver)?.label ?? provider.driver,
      models: options.flatMap((option) => {
        const model =
          option.instanceId === provider.instanceId
            ? provider.models.find(({ slug }) => slug === option.model)
            : undefined;
        return model ? [{ ...model, label: delegateModelLabel(model, provider.driver) }] : [];
      }),
      usageFor: (model) => usage && accountUsageForModel(usage, model, now),
    };
  });
  return matchDelegateTargets({
    query: input.query,
    targets: delegateAccountTargets(accounts, own),
    recent: input.recent,
  })
    .slice(0, MAX_CHOICES)
    .map(({ delegation, target, usedBefore }) => ({
      id: `delegate:${target.instanceId}:${target.model}`,
      delegation,
      label: delegationTitle(delegation, target),
      account: delegationAccount(target, resolve),
      note: delegateChoiceNote({ target, usedBefore }, resolve),
      room: delegateRoomText(target, { now, showUsed, resolve }),
      driver: target.driverKind,
      iconUrl: providers.find((provider) => provider.driver === target.driverKind)?.iconUrl,
    }));
}

/** Whether a draft holds a `/delegate` chip. Asked on every keystroke, so a plain search goes first. */
export const handsWorkOver = (draft: string) =>
  draft.includes(" × model:") &&
  mentionsOutsideCodeBlocks(draft).some((mention) => "delegation" in mention);

const isAhead = (at: string | null | undefined, now: number): at is string =>
  at != null && Date.parse(at) > now;

const timeLeft = (at: string, now: number, resolve: MessageResolver) =>
  formatDuration(Date.parse(at) - now, resolve);

/**
 * What to say before work is handed over from an account that is used up itself: its agent would
 * stop before it starts anyone. Null while the thread's own usage limit notice already says it.
 */
export function usedUpNotice(input: {
  readonly presentations: LimitPresentations;
  readonly environmentId: EnvironmentId;
  /** What the message will run on. */
  readonly selection: Pick<ModelSelection, "instanceId" | "model">;
  readonly runtime:
    | {
        readonly status: string;
        readonly providerInstanceId?: string | null | undefined;
        readonly lastErrorClass?: string | null | undefined;
      }
    | null
    | undefined;
  readonly now: number;
  readonly resolve: MessageResolver;
}): { readonly title: string; readonly detail: string } | null {
  const { selection, runtime, now, resolve } = input;
  if (
    runtime?.status === "failed" &&
    runtime.lastErrorClass === "usage_limit" &&
    runtime.providerInstanceId === selection.instanceId
  ) {
    return null;
  }
  const usage = accountUsageReader(input)(selection.instanceId, selection.model);
  const window = usage?.level === "out" ? usage.tightest : null;
  if (!usage || !window || window.overageAllowed) return null;
  const account = resolveProviderInstanceDisplayName(usage.provider);
  return {
    title: resolve(msg`${{ account }} is used up`),
    detail: isAhead(window.resetsAt, now)
      ? resolve(
          msg`Back in ${{ duration: timeLeft(window.resetsAt, now, resolve) }}. Until then this thread's agent may be unable to start subagents.`,
        )
      : resolve(msg("This thread's agent may be unable to start subagents.")),
  };
}

/** What a line reads to tell whether work that stopped at a limit can go elsewhere, and when not. */
export interface DelegationLimits {
  readonly presentations: LimitPresentations;
  readonly environmentId: EnvironmentId;
  readonly now: number;
  /** The subagents' threads, which hold the reset their provider gave when it stopped them. */
  readonly children: ReadonlyArray<{
    readonly id: ThreadId;
    readonly usageLimitResetAt?: string | null | undefined;
  }>;
}

/** Whether another account can take over from subagents that hit a limit, else when one is back. */
function afterLimit(
  { model }: Pick<Delegation, "model">,
  driver: ProviderDriverKind | null,
  stopped: ReadonlyArray<DelegationHelper>,
  names: DelegationNames,
  { now, children, ...limits }: DelegationLimits,
): { readonly canMove: boolean; readonly backAt: string | null } {
  const read = accountUsageReader({ ...limits, now });
  const resets = stopped.map(({ childThreadId, providerInstanceId, model: ranOn }) => {
    const usage = read(ProviderInstanceId.make(providerInstanceId), ranOn);
    return {
      account: providerInstanceId,
      at:
        children.find(({ id }) => id === childThreadId)?.usageLimitResetAt ??
        (usage?.level === "out" ? usage.tightest?.resetsAt : null),
    };
  });
  const isBack = (account: string) =>
    resets.every((reset) => reset.account !== account || (reset.at && !isAhead(reset.at, now)));
  const canMove =
    driver !== null &&
    names
      .accountsFor(driver, model)
      .some(
        ({ instanceId }) =>
          resets.some(({ account }) => account !== instanceId) &&
          isBack(instanceId) &&
          accountHasRoom({ instanceId, usage: read(instanceId, model) }),
      );
  const [first] = copySorted(
    resets.flatMap(({ at }) => (isAhead(at, now) ? [at] : [])),
    (left, right) => Date.parse(left) - Date.parse(right),
  );
  return { canMove, backAt: first ?? null };
}

export interface DelegationWarning {
  readonly text: string;
  /** Writes `draft` into the message box; it never sends anything. */
  readonly action?: { readonly label: string; readonly draft: string };
}

export interface DelegationLine {
  /** Where the message has the delegation, which tells a message's lines apart. */
  readonly at: number;
  readonly summary: string;
  readonly warnings: ReadonlyArray<DelegationWarning>;
  readonly helpers: ReadonlyArray<{
    readonly id: string;
    readonly childThreadId: ThreadId | null;
    readonly title: string;
    readonly account: string;
    readonly state: DelegationHelper["state"];
    readonly stateLabel: string;
  }>;
}

const STATE_LABELS = {
  working: msg("Working"),
  done: msg({ context: "a subagent's work" })`Finished`,
  stopped: msg({ context: "a subagent's work" })`Stopped`,
  "out-of-limit": msg("Stopped at a usage limit"),
} as const;

function delegationLine(
  result: DelegationResult,
  names: DelegationNames,
  limits: DelegationLimits,
  resolve: MessageResolver,
): DelegationLine | null {
  const { delegation, helpers, missing, agentLimit } = result;
  // Until the first one starts there is nothing to say that the message doesn't.
  if (helpers.length === 0 && missing === 0) return null;
  const target = names.target(delegation);
  const named = target ?? { modelLabel: delegation.model, efforts: [], defaultEffort: null };
  const inState = (state: DelegationHelper["state"]) =>
    helpers.filter((helper) => helper.state === state).length;
  const started = helpers.length;
  const working = inState("working");
  const done = inState("done");
  const stopped = inState("stopped");
  const outOfLimit = inState("out-of-limit");
  const summary = [
    resolve(msg`Asked for ${{ title: delegationTitle(delegation, named) }}`),
    done < started ? resolve(msg`${{ started }} started`) : null,
    working > 0 ? resolve(msg`${{ working }} working`) : null,
    done > 0 ? resolve(msg`${{ done }} finished`) : null,
    stopped > 0 ? resolve(msg`${{ stopped }} stopped`) : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const { now } = limits;
  const back = (at: string | null) =>
    isAhead(at, now) ? resolve(msg`back in ${{ duration: timeLeft(at, now, resolve) }}`) : null;
  const warnings: DelegationWarning[] = [];
  if (missing > 0) {
    const only =
      started === 0
        ? null
        : resolve(msg`Only ${{ started }} of ${{ asked: delegation.count }} started`);
    const why = agentLimit
      ? [resolve(msg("The main agent stopped at its own usage limit")), back(agentLimit.resetAt)]
      : [];
    // An agent without room can't be asked for more.
    const canAsk = !agentLimit || (agentLimit.resetAt && !isAhead(agentLimit.resetAt, now));
    warnings.push({
      text: [only ?? (agentLimit ? null : resolve(msg("None started"))), ...why]
        .filter(Boolean)
        .join(" · "),
      ...(canAsk && {
        action: {
          label: resolve(msg`Ask for ${{ missing }} more`),
          // What an agent is told stays English.
          draft: `Start the missing ones: ${formatDelegation({ ...delegation, count: missing })} `,
        },
      }),
    });
  }
  const [elsewhere, ...alsoElsewhere] = helpers.filter(({ model }) => model !== delegation.model);
  if (elsewhere) {
    const model = names.modelLabel(elsewhere.providerInstanceId, elsewhere.model);
    warnings.push({
      text: resolve(msg`${{ count: alsoElsewhere.length + 1 }} ran on ${{ model }}`),
    });
  }
  const ranAt = (helper: DelegationHelper) => helper.effort ?? named.defaultEffort;
  const [otherEffort, ...alsoOther] = helpers.filter(
    (helper) =>
      helper.model === delegation.model &&
      delegation.effort !== null &&
      ranAt(helper) !== null &&
      ranAt(helper) !== delegation.effort,
  );
  if (otherEffort) {
    const effort = effortLabel(named, ranAt(otherEffort) ?? "");
    warnings.push({
      text: resolve(msg`${{ count: alsoOther.length + 1 }} ran at ${{ effort }}`),
    });
  }
  if (outOfLimit > 0) {
    const driver = names.driverOf(delegation.instanceId);
    const stoppedAtLimit = helpers.filter(({ state }) => state === "out-of-limit");
    const { canMove, backAt } = afterLimit(delegation, driver, stoppedAtLimit, names, limits);
    const text = resolve(msg`${{ count: outOfLimit }} stopped at a usage limit`);
    warnings.push(
      driver !== null && canMove
        ? {
            text,
            action: {
              label: resolve(msg("Run on another account")),
              draft: `Do again what stopped at a usage limit: ${formatDelegation({
                ...delegation,
                instanceId: anyAccountId(driver),
                count: outOfLimit,
              })} `,
            },
          }
        : { text: [text, back(backAt)].filter(Boolean).join(" · ") },
    );
  }
  return {
    at: result.at,
    summary,
    warnings,
    helpers: helpers.map((helper) => ({
      id: helper.id,
      childThreadId: helper.childThreadId,
      title: formatSubagentDisplayTitle(helper.title ?? resolve(msg("Subagent"))),
      account: names.accountName(helper.providerInstanceId),
      state: helper.state,
      stateLabel: resolve(STATE_LABELS[helper.state]),
    })),
  };
}

/** What stands under a message that hands work over, one line for each delegation in it. */
export const delegationLines = (
  results: ReadonlyArray<DelegationResult>,
  names: DelegationNames,
  limits: DelegationLimits,
  resolve: MessageResolver,
): ReadonlyArray<DelegationLine> =>
  results.flatMap((result) => delegationLine(result, names, limits, resolve) ?? []);
