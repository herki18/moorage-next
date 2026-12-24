import {
  normalizeProviderAccentColor,
  resolveProviderInstanceDisplayName,
} from "@t3tools/client-runtime/state/provider-instance-display";
import type { ServerConfig } from "@t3tools/contracts/server";
import {
  type AccountUsage,
  type AccountUsageLevel,
  accountUsageForModel,
} from "@t3tools/shared/moorageAccountUsage";
import { remainingPercent, usageLimitDisplayPercent } from "@t3tools/shared/usageLimits";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { msg } from "gt-i18n";
import { View } from "nitro-ui-renderer";

import type { MessageResolver } from "../i18n/messages.ts";
import { buildSubagentProviderLookup } from "../features/thread/SubagentMeta.tsx";
import { useProviderColors } from "../features/usage/usageColors.ts";
import { usageProviderKind } from "../features/usage/usageProviders.ts";
import { useTheme } from "../ui/theme.ts";

/** The initials and color that tell an account from others of its provider. */
export type AccountBadge = {
  readonly displayName: string;
  readonly accentColor: string | null;
  readonly showBadge: boolean;
};

export function accountBadges(
  config: ServerConfig | null | undefined,
): ReadonlyMap<string, AccountBadge> {
  const badges = new Map<string, AccountBadge>();
  for (const [instanceId, entry] of buildSubagentProviderLookup(config).byInstanceId) {
    badges.set(instanceId, {
      displayName: resolveProviderInstanceDisplayName(entry.provider),
      accentColor: entry.provider.accentColor ?? null,
      showBadge: entry.showBadge,
    });
  }
  return badges;
}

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

export const usageLevelColor = (level: AccountUsageLevel, muted: string) =>
  level === "ok" ? muted : LEVEL_COLOR[level];

/** What's left on an account as a screen reader says it, with the reset once it is low. */
export function spokenUsage(
  usage: AccountUsage | null | undefined,
  now: number,
  showUsed: boolean,
  m: MessageResolver,
): string | null {
  const window = usage?.tightest;
  if (!usage || !window) return null;
  const remaining = remainingPercent(window);
  return [
    window.label,
    showUsed
      ? m(msg`${{ used: usageLimitDisplayPercent(remaining, true) }}% used`)
      : m(msg`${{ remaining }}% left`),
    usage.level === "ok" ? null : formatResetsIn(window, now, m),
  ]
    .filter(Boolean)
    .join(", ");
}

/** What's left of the limit that runs out first for one model, beside it in the model sheet. */
export function modelUsageLabel(
  usage: AccountUsage | undefined,
  model: string,
  now: number,
  showUsed: boolean,
  m: MessageResolver,
): { readonly text: string; readonly level: AccountUsageLevel } | null {
  if (!usage) return null;
  const narrowed = accountUsageForModel(usage, model, now);
  const window = narrowed.tightest;
  if (!window) return null;
  const remaining = remainingPercent(window);
  const limit = window.label;
  return {
    text: showUsed
      ? m(msg`${{ limit }} ${{ used: usageLimitDisplayPercent(remaining, true) }}% used`)
      : m(msg`${{ limit }} ${{ remaining }}%`),
    level: narrowed.level,
  };
}
