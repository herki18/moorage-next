import { useAtomValue } from "@effect/atom-react";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { UsageLimitsReport } from "@t3tools/contracts/providerUsageLimits";
import {
  type AccountUsage,
  type AccountUsageLevel,
  accountUsageForModel,
  accountsInUseFirst,
} from "@t3tools/shared/moorageAccountUsage";
import { limitName } from "@t3tools/shared/moorageAccountUsageCopy";
import { remainingPercent, usageLimitDisplayPercent } from "@t3tools/shared/usageLimits";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { type MessageResolver, useMessages } from "../i18n/messages.ts";
import { useProviderColors } from "../features/usage/usageColors.ts";
import { usageProviderKind } from "../features/usage/usageProviders.ts";
import { useNowMinuteMs } from "../features/usage/UsageLimits.tsx";
import { environmentPresentations } from "../state/environments.ts";
import { type Theme, useTheme } from "../ui/theme.ts";

/** What a row needs to draw an account's bar, kept small so list rows compare cheaply. */
export type UsageMark = {
  /** How far the bar is filled; a used-up account's is full, in the danger color. */
  readonly fill: number;
  readonly level: AccountUsageLevel;
  readonly color: string | null;
};

export function usageMark(
  usage: AccountUsage | null | undefined,
  showUsed: boolean,
): UsageMark | null {
  if (!usage?.tightest) return null;
  return {
    fill:
      usage.level === "out"
        ? 100
        : usageLimitDisplayPercent(remainingPercent(usage.tightest), showUsed),
    level: usage.level,
    color: normalizeProviderAccentColor(usage.account.accentColor) ?? null,
  };
}

export const sameUsageMark = (left: UsageMark | null, right: UsageMark | null) =>
  left?.fill === right?.fill && left?.level === right?.level && left?.color === right?.color;

// apps/mobile's fixed bg-red-500 / bg-amber-500, as the composer's usage card draws them.
const LEVEL_COLOR = { low: "#fe9a00", out: "#fb2c36" } as const;

function useMarkColor(mark: UsageMark | null, driver: string | null): string {
  const theme = useTheme();
  const colors = useProviderColors();
  if (mark === null) return theme.foreground;
  if (mark.level !== "ok") return LEVEL_COLOR[mark.level];
  const kind = driver === null ? null : usageProviderKind(driver);
  return mark.color ?? (kind ? colors[kind] : theme.foreground);
}

/** A thin bar of what's left or used, pinned to the bottom of its parent. */
export function UsageBar(props: {
  readonly mark: UsageMark | null;
  readonly driver: string | null;
  readonly inset: number;
  readonly bottom: number;
}) {
  const theme = useTheme();
  const color = useMarkColor(props.mark, props.driver);
  if (props.mark === null) return null;
  return (
    <View
      isUserInteractionEnabled={false}
      layout={{
        position: "absolute",
        left: props.inset,
        right: props.inset,
        bottom: props.bottom,
        height: 3,
        flexDirection: "row",
        overflow: "hidden",
      }}
      style={{ background: theme.subtle, cornerRadius: 1.5 }}
    >
      <View layout={{ flex: props.mark.fill }} style={{ background: color, cornerRadius: 1.5 }} />
      <View layout={{ flex: 100 - props.mark.fill }} />
    </View>
  );
}

/** A dot in the corner of an account's icon when it is low or used up. */
export function UsageDot(props: { readonly mark: UsageMark | null }) {
  if (props.mark === null || props.mark.level === "ok") return null;
  return (
    <View
      isUserInteractionEnabled={false}
      layout={{ position: "absolute", top: 5, right: 5, width: 7, height: 7 }}
      style={{ background: LEVEL_COLOR[props.mark.level], cornerRadius: 3.5 }}
    />
  );
}

/** The color of words about a level: the marks' own colors are too light to read as text. */
export const usageLevelColor = (level: AccountUsageLevel, theme: Theme, ok: string) =>
  level === "ok" ? ok : level === "low" ? theme.warningForeground : theme.danger;

/**
 * How visible an account's icon is in the model sheet's rail: a used-up one steps back. `strong` is
 * the selected one and those with initials, which must stay readable.
 */
export const railIconOpacity = (mark: UsageMark | null, strong: boolean) =>
  mark?.level === "out" ? (strong ? 0.72 : 0.4) : strong ? 1 : 0.72;

/**
 * What's left on an account as a screen reader says it, with the reset once it is low, or always
 * in the model sheet's rail.
 */
export function spokenUsage(
  usage: AccountUsage | null | undefined,
  now: number,
  showUsed: boolean,
  m: MessageResolver,
  alwaysReset = false,
): string | null {
  const window = usage?.tightest;
  if (!usage || !window) return null;
  const remaining = remainingPercent(window);
  return [
    limitName(window, m),
    showUsed
      ? m(msg`${{ used: usageLimitDisplayPercent(remaining, true) }}% used`)
      : m(msg`${{ remaining }}% left`),
    usage.level === "ok" && !alwaysReset ? null : formatResetsIn(window, now, m),
  ]
    .filter(Boolean)
    .join(", ");
}

export interface ModelUsage {
  readonly text: string;
  readonly level: AccountUsageLevel;
  /** The same as a screen reader says it. */
  readonly spoken: string | null;
}

/** What's left of the limit that runs out first for one model, beside it in the model sheet. */
export function modelUsageLabel(
  usage: AccountUsage | undefined,
  model: string,
  now: number,
  showUsed: boolean,
  m: MessageResolver,
): ModelUsage | null {
  if (!usage) return null;
  const narrowed = accountUsageForModel(usage, model, now);
  const window = narrowed.tightest;
  if (!window) return null;
  const remaining = remainingPercent(window);
  const limit = limitName(window, m);
  return {
    text: showUsed
      ? m(msg`${{ limit }} ${{ used: usageLimitDisplayPercent(remaining, true) }}% used`)
      : m(msg`${{ limit }} ${{ remaining }}%`),
    level: narrowed.level,
    spoken: spokenUsage(narrowed, now, showUsed, m),
  };
}

/** The accounts of the usage limits card, the one in use first, with the model sheet's numbers. */
export function useAccountsInUseFirst(
  report: UsageLimitsReport | null,
  environmentId: EnvironmentId,
  selection: ModelSelection | null,
) {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const now = useNowMinuteMs();
  return {
    accounts:
      report && selection
        ? accountsInUseFirst({ presentations, environmentId, now }, selection, report.accounts)
        : [],
    now,
  };
}

export function InUseBadge() {
  const theme = useTheme();
  const m = useMessages();
  return (
    <View
      layout={{
        flexShrink: 0,
        paddingLeft: 6,
        paddingRight: 6,
        paddingTop: 2,
        paddingBottom: 2,
      }}
      style={{ background: theme.subtle, cornerRadius: 6 }}
    >
      <Text fontSize={11} fontWeight="semibold" color={theme.muted}>
        {m(msg({ context: "the account the selected model runs on" })`In use`)}
      </Text>
    </View>
  );
}
