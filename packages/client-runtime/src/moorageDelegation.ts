import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { copySorted } from "@t3tools/shared/Array";
import { selectableProviderOptionChoices } from "@t3tools/shared/model";
import type { AccountUsage } from "@t3tools/shared/moorageAccountUsage";
import {
  type AccountChoice,
  accountHasRoom,
  anyAccountId,
  pickAnyAccount,
} from "@t3tools/shared/moorageAnyAccount";
import { composerCodeBlockRanges } from "@t3tools/shared/composerCodeFence";
import { excludeOverlappingRanges } from "@t3tools/shared/composerInlineTokens";
import type { ComposerTrigger } from "@t3tools/shared/composerTrigger";
import { foldSearchText } from "@t3tools/shared/path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  collectComposerModelMentions,
  composerModelMentionCandidates,
  type ComposerModelMentionOccurrence,
  formatComposerModelMention,
} from "./composerModelMentions.ts";
import { isReasoningSelect } from "./modelTraits.ts";

const DELEGATE_COMMAND = "delegate";
export const MAX_DELEGATES = 99;

/** Work handed to helpers: how many, on which account and model, at which effort. */
export interface Delegation {
  readonly count: number;
  /** A provider instance, or an id from `anyAccountId`. */
  readonly instanceId: string;
  readonly model: string;
  /** Null when the model has no effort to choose. */
  readonly effort: string | null;
}

/**
 * The words a message carries for it. It is the ordinary `model:` mention with the count before and
 * the effort after, so a client that doesn't know delegations still draws the model's chip. The
 * `×` tells a chosen count from a number that happens to stand before a mention.
 */
export function formatDelegation({ count, instanceId, model, effort }: Delegation): string {
  const mention = `${count} × ${formatComposerModelMention(instanceId, model)}`;
  return effort === null ? mention : `${mention} effort:${effort}`;
}

const COUNT_BEFORE = /(?<![^\s,(["'])([1-9]\d?) × $/u;
const EFFORT_AFTER = /^ effort:([a-zA-Z0-9]+(?:[_-][a-zA-Z0-9]+)*)/u;

export interface DelegationOccurrence extends ComposerModelMentionOccurrence {
  readonly delegation: Delegation;
}

function delegationAround(
  text: string,
  mention: ComposerModelMentionOccurrence,
): DelegationOccurrence | null {
  const count = COUNT_BEFORE.exec(text.slice(Math.max(0, mention.start - 6), mention.start));
  if (!count) return null;
  const effort = EFFORT_AFTER.exec(text.slice(mention.end, mention.end + 48));
  const start = mention.start - count[0].length;
  const end = mention.end + (effort?.[0].length ?? 0);
  const { instanceId, model } = mention;
  return {
    instanceId,
    model,
    source: text.slice(start, end),
    start,
    end,
    delegation: { count: Number(count[1]), instanceId, model, effort: effort?.[1] ?? null },
  };
}

/** Every `model:` mention in a text; one that hands over work spans its count and effort too. */
export function collectModelMentionsAndDelegations(
  text: string,
): ReadonlyArray<ComposerModelMentionOccurrence | DelegationOccurrence> {
  return collectComposerModelMentions(text).map(
    (mention) => delegationAround(text, mention) ?? mention,
  );
}

/** `composerModelMentionCandidates`; an effort after the model already ends its name. */
const candidatesOf = (mention: ComposerModelMentionOccurrence | DelegationOccurrence) =>
  "delegation" in mention && mention.delegation.effort !== null
    ? [mention]
    : composerModelMentionCandidates(mention);

/** `composerModelMentionSources` for texts that may hand work over too. */
export function modelMentionAndDelegationSources(text: string): ReadonlyArray<string> {
  return [
    ...new Set(
      collectModelMentionsAndDelegations(text).flatMap((mention) =>
        candidatesOf(mention).map(({ source }) => source),
      ),
    ),
  ].sort();
}

/** Leaves out those in fenced code blocks, as `collectModelMentionsOutsideCodeBlocks` does. */
export function mentionsOutsideCodeBlocks(
  text: string,
): ReadonlyArray<ComposerModelMentionOccurrence | DelegationOccurrence> {
  const mentions = collectModelMentionsAndDelegations(text);
  if (mentions.length === 0) return mentions;
  return excludeOverlappingRanges(mentions, composerCodeBlockRanges(text));
}

export function collectDelegations(text: string): ReadonlyArray<DelegationOccurrence> {
  return collectModelMentionsAndDelegations(text).filter((mention) => "delegation" in mention);
}

/** `composerModelMentionsToPlainText` for texts that may hand work over too. */
export function modelMentionsToPlainText(
  text: string,
  labelFor: (source: string) => string | undefined,
): string {
  let result = "";
  let cursor = 0;
  for (const mention of mentionsOutsideCodeBlocks(text)) {
    for (const candidate of candidatesOf(mention)) {
      const label = labelFor(candidate.source);
      if (label === undefined) continue;
      result += text.slice(cursor, candidate.start) + label;
      cursor = candidate.end;
      break;
    }
  }
  return result + text.slice(cursor);
}

/** The delegation a chip's source text stands for, or null when it only names a model. */
export function parseDelegation(source: string): Delegation | null {
  const [found] = collectDelegations(source);
  return found && found.source === source ? found.delegation : null;
}

const DELEGATE_TRIGGER = /(?:^|\s)(\/delegate[ \u00a0]([^\n]*))$/iu;
/** `/d `, unless a word after it starts with a slash too, as in `cmd /d /c`. */
const SHORT_TRIGGER = /(?:^|\s)(\/d[ \u00a0]((?!\/)(?:(?!\s\/)[^\n])*))$/iu;
/** A one-letter switch, as in `reg add … /v Name /d 1`: the line is a command for a Windows shell. */
const SWITCH = /(?:^|\s)\/[a-z?](?=\s)/iu;
const MAX_QUERY_WORDS = 7;

/**
 * `/delegate 5 opus high` up to the caret. Unlike other commands its choices are typed with spaces,
 * so it stays open past them, but not into a sentence that only mentions the command. `/d ` opens the
 * same list, where `offersShortDelegate` allows it.
 */
export function detectDelegateTrigger(text: string, cursor: number, offersShort = true) {
  const line = text.slice(text.lastIndexOf("\n", cursor - 1) + 1, cursor);
  let match = DELEGATE_TRIGGER.exec(line);
  if (!match && offersShort) {
    match = SHORT_TRIGGER.exec(line);
    if (match && SWITCH.test(line.slice(0, match.index + 1))) return null;
  }
  if (!match) return null;
  const query = match[2]!;
  if (query.trim().split(/\s+/u).length > MAX_QUERY_WORDS || query.includes("model:")) return null;
  return {
    kind: "slash-command" as const,
    query: `${DELEGATE_COMMAND} ${query}`,
    rangeStart: cursor - match[1]!.length,
    rangeEnd: cursor,
  };
}

/** What was typed after `/delegate `, or null when a slash trigger's query is another command. */
export function delegateQuery(slashQuery: string): string | null {
  return slashQuery.toLowerCase().startsWith(`${DELEGATE_COMMAND} `)
    ? slashQuery.slice(DELEGATE_COMMAND.length + 1)
    : null;
}

/** Whether `/d ` opened the list, although the trigger names the command in full. */
export const isShortDelegateTrigger = (trigger: ComposerTrigger) =>
  trigger.kind === "slash-command" &&
  delegateQuery(trigger.query) !== null &&
  trigger.rangeEnd - trigger.rangeStart <= trigger.query.length;

/** A message that still opens with the command: an agent would take it for one of its own. */
export const startsWithDelegateCommand = (text: string, offersShort = true) =>
  /^\s*\/delegate(?:\s|$)/iu.test(text) ||
  (offersShort && /^\s*\/d(?:\s+[^\s/]|\s*$)/iu.test(text));

export interface DelegateEffort {
  readonly id: string;
  readonly label: string;
}

/** The efforts a model offers, in its own order, and the one it runs at when none is named. */
export function delegateEfforts(model: Pick<ServerProviderModel, "capabilities">): {
  readonly efforts: ReadonlyArray<DelegateEffort>;
  readonly defaultEffort: string | null;
} {
  const descriptor = model.capabilities?.optionDescriptors?.find(isReasoningSelect);
  if (!descriptor) return { efforts: [], defaultEffort: null };
  const choices = selectableProviderOptionChoices(descriptor);
  const byDefault = choices.find((choice) => choice.isDefault) ?? choices[0];
  return {
    efforts: choices.map(({ id, label }) => ({ id, label })),
    defaultEffort: byDefault?.id ?? null,
  };
}

/** One account's model that work can go to, or a model on any account of its provider. */
export interface DelegateTarget {
  readonly instanceId: string;
  readonly model: string;
  /** Everything a typed word may match: model, provider and account names. */
  readonly names: ReadonlyArray<string | undefined>;
  /** Null for any account of the provider. */
  readonly accountName: string | null;
  readonly efforts: ReadonlyArray<DelegateEffort>;
  readonly defaultEffort: string | null;
  readonly isAny: boolean;
  /** The account the thread itself runs on, which its own work already uses up. */
  readonly isOwn: boolean;
  /** Has no room now, so it goes last. */
  readonly isOut: boolean;
}

export interface DelegateMatch<Target extends DelegateTarget> {
  readonly delegation: Delegation;
  readonly target: Target;
  readonly usedBefore: boolean;
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** Whether a word opens one of the names, or is the number a name ends in, as `78` in `work78`. */
function opensName(names: string, word: string): boolean {
  const escaped = escapeRegExp(word);
  return (
    new RegExp(`(?:^|[^\\p{L}\\p{M}\\p{N}])${escaped}`, "u").test(names) ||
    (/^\d+$/u.test(word) && new RegExp(`\\p{L}${escaped}(?!\\p{N})`, "u").test(names))
  );
}

/** The two-digit numbers that end an account's name after a letter, as `78` in `work78`. */
const accountNumbers = (targets: ReadonlyArray<DelegateTarget>): ReadonlySet<string> =>
  new Set(
    targets.flatMap(({ accountName }) =>
      Array.from(
        foldSearchText(accountName ?? "").matchAll(/\p{L}(\d\d)(?![\p{L}\p{N}])/gu),
        (match) => match[1]!,
      ),
    ),
  );

/**
 * The count and the other words. An account's number is not the count, unless another one follows
 * it: in `10 opus 20` the first is how many, as in `5 opus 20`.
 */
function parseQuery(query: string, ofAccounts: ReadonlySet<string>) {
  const words = foldSearchText(query)
    .replace(/\bextra[ -]high\b|\bx-high\b/gu, "xhigh")
    .replace(/(^|\s)(\d\d?)\s+[x×](?=\s|$)/gu, "$1$2x")
    .split(/\s+/u)
    .filter(Boolean);
  const numbers = words.flatMap((word, index) =>
    /^[x×]?[1-9]\d?[x×]?$/u.test(word) ? [index] : [],
  );
  const at =
    numbers.find((index) => !ofAccounts.has(words[index]!)) ??
    (numbers.length > 1 ? numbers[0] : undefined);
  if (at === undefined) return { count: null, words };
  return {
    count: Number(words[at]!.replace(/[x×]/gu, "")),
    words: words.filter((_, index) => index !== at),
  };
}

function effortNamed(target: DelegateTarget, word: string, exactly: boolean): string | null {
  const effort = target.efforts.find(({ id, label }) =>
    [id, label].some((name) => {
      const folded = foldSearchText(name).replace(/\s+/gu, "");
      return exactly ? folded === word : word.length > 1 && folded.startsWith(word);
    }),
  );
  return effort?.id ?? null;
}

const sameTarget = (
  left: Pick<Delegation, "instanceId" | "model">,
  right: Pick<Delegation, "instanceId" | "model">,
) => left.instanceId === right.instanceId && left.model === right.model;

/** The effort last used with a model on any account, when the target offers it, else its default. */
export function usualEffort(
  target: Pick<DelegateTarget, "model" | "efforts" | "defaultEffort">,
  recent: ReadonlyArray<Delegation>,
): string | null {
  const last = recent.find(({ model, effort }) => model === target.model && effort !== null);
  return target.efforts.some(({ id }) => id === last?.effort) ? last!.effort : target.defaultEffort;
}

/**
 * The choices for what was typed after `/delegate`, best first: what was used last, then any
 * account, then single accounts with the thread's own behind them. Every word must match; a number
 * is how many, a word that is an effort sets it, and all others narrow the list. A choice used
 * before keeps its count until one is typed.
 */
export function matchDelegateTargets<Target extends DelegateTarget>(input: {
  readonly query: string;
  readonly targets: ReadonlyArray<Target>;
  /** Earlier choices, the latest first. */
  readonly recent: ReadonlyArray<Delegation>;
}): ReadonlyArray<DelegateMatch<Target>> {
  const found = matchQuery(input, parseQuery(input.query, accountNumbers(input.targets)));
  // `10 gemini` where only a Claude account is called `work10`: the number is how many after all.
  return found.length > 0 || !/^\s*\d\d\s/u.test(input.query)
    ? found
    : matchQuery(input, parseQuery(input.query, new Set()));
}

function matchQuery<Target extends DelegateTarget>(
  { recent, targets }: Parameters<typeof matchDelegateTargets<Target>>[0],
  { count, words }: ReturnType<typeof parseQuery>,
): ReadonlyArray<DelegateMatch<Target>> {
  const typedNothing = count === null && words.length === 0;
  const found: Array<{ match: DelegateMatch<Target>; rank: number }> = [];
  for (const target of targets) {
    const names = foldSearchText(target.names.filter(Boolean).join(" "));
    let effort: string | null = null;
    const matches = words.every((word) => {
      const exact = effortNamed(target, word, true);
      if (exact !== null) {
        effort = exact;
        return true;
      }
      if (opensName(names, word)) return true;
      const started = effortNamed(target, word, false);
      if (started !== null) effort = started;
      return started !== null;
    });
    if (!matches) continue;
    const usedAt = recent.findIndex((used) => sameTarget(used, target));
    const last = recent[usedAt];
    found.push({
      match: {
        target,
        usedBefore: usedAt >= 0,
        delegation: {
          count: count ?? last?.count ?? 1,
          instanceId: target.instanceId,
          model: target.model,
          effort:
            effort ??
            (typedNothing && target.efforts.some(({ id }) => id === last?.effort)
              ? last!.effort
              : usualEffort(target, recent)),
        },
      },
      rank: target.isOut
        ? 4000
        : usedAt >= 0
          ? usedAt
          : target.isAny
            ? 1000
            : target.isOwn
              ? 3000
              : 2000,
    });
  }
  // Sorting keeps the given order within a rank.
  return copySorted(found, (left, right) => left.rank - right.rank).map(({ match }) => match);
}

const RECENT_LIMIT = 8;

/** Earlier choices with a new one in front, each account and model once. */
export function withRecentDelegation(
  recent: ReadonlyArray<Delegation>,
  used: Delegation,
): ReadonlyArray<Delegation> {
  return [used, ...recent.filter((earlier) => !sameTarget(earlier, used))].slice(0, RECENT_LIMIT);
}

export const RecentDelegationsSchema = Schema.Array(
  Schema.Struct({
    count: Schema.Number,
    instanceId: Schema.String,
    model: Schema.String,
    effort: Schema.NullOr(Schema.String),
  }),
);
const decodeRecent = Schema.decodeUnknownOption(RecentDelegationsSchema);

/** Earlier choices by machine, because accounts belong to one. */
export type RecentDelegationsByMachine = Readonly<Record<string, ReadonlyArray<Delegation>>>;
export const RecentDelegationsByMachineSchema = Schema.Record(
  Schema.String,
  RecentDelegationsSchema,
);

/** What a client saved; an entry it can't read is left out. */
export function decodeRecentDelegations(saved: unknown): RecentDelegationsByMachine {
  if (typeof saved !== "object" || saved === null || Array.isArray(saved)) return {};
  return Object.fromEntries(
    Object.entries(saved).flatMap(([environmentId, value]) => {
      const recent = Option.getOrNull(decodeRecent(value));
      return recent === null ? [] : [[environmentId, recent] as const];
    }),
  );
}

export const rememberDelegationOn = (
  recent: RecentDelegationsByMachine,
  environmentId: string,
  used: Delegation,
): RecentDelegationsByMachine => ({
  ...recent,
  [environmentId]: withRecentDelegation(recent[environmentId] ?? [], used),
});

/** An account with the models it offers, as the client's own model picker lists them. */
export interface DelegateAccount {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  /** The account's own name, and that of its provider ("Claude"). */
  readonly name: string;
  readonly providerName: string;
  readonly models: ReadonlyArray<
    Pick<ServerProviderModel, "slug" | "name" | "shortName" | "subProvider"> & {
      /** The name to show. */
      readonly label: string;
      readonly capabilities: ServerProviderModel["capabilities"] | undefined;
    }
  >;
  readonly usageFor: (model: string) => AccountUsage | null;
}

export interface DelegateAccountTarget extends DelegateTarget {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly modelLabel: string;
  readonly providerName: string;
  /** For the model. For any account it is the one back first, and only once all are used up. */
  readonly usage: AccountUsage | null;
  /** For any account: how many of them have room for the model. */
  readonly room: { readonly open: number; readonly total: number } | null;
}

/**
 * Everything work can go to. A model that several accounts of one provider offer can also go to
 * any of them; the server then picks one with room for each helper.
 */
export function delegateAccountTargets(
  accounts: ReadonlyArray<DelegateAccount>,
  own: ProviderInstanceId | null,
): ReadonlyArray<DelegateAccountTarget> {
  const targets: DelegateAccountTarget[] = [];
  const shared = new Map<string, Array<{ choice: AccountChoice; target: DelegateAccountTarget }>>();
  for (const account of accounts) {
    for (const model of account.models) {
      const usage = account.usageFor(model.slug);
      const target: DelegateAccountTarget = {
        instanceId: account.instanceId,
        driverKind: account.driverKind,
        model: model.slug,
        modelLabel: model.label,
        accountName: account.name,
        providerName: account.providerName,
        names: [
          model.name,
          model.shortName,
          model.slug,
          model.subProvider,
          account.providerName,
          account.driverKind,
          account.name,
          account.instanceId,
        ],
        ...delegateEfforts({ capabilities: model.capabilities ?? null }),
        usage,
        room: null,
        isAny: false,
        isOwn: account.instanceId === own,
        isOut: usage?.level === "out",
      };
      targets.push(target);
      const key = `${account.driverKind}\u0000${model.slug}`;
      const group = shared.get(key) ?? [];
      group.push({ choice: { instanceId: account.instanceId, usage }, target });
      shared.set(key, group);
    }
  }
  const anyTargets = [...shared.values()].flatMap((group) => {
    const [first] = group;
    if (!first || group.length < 2) return [];
    const { target } = first;
    const instanceId = anyAccountId(target.driverKind);
    if (accounts.some((account) => account.instanceId === instanceId)) return [];
    const pick = pickAnyAccount({
      choices: group.map(({ choice }) => choice),
      own: own ?? target.instanceId,
      given: new Map(),
    });
    return {
      ...target,
      instanceId,
      accountName: null,
      names: [...target.names.slice(0, 6), "any"],
      usage: pick.instanceId === null ? (pick.backFirst?.usage ?? null) : null,
      room: {
        open: group.filter(({ choice }) => accountHasRoom(choice)).length,
        total: group.length,
      },
      isAny: true,
      isOwn: false,
      isOut: pick.instanceId === null,
    };
  });
  return [...anyTargets, ...targets];
}
