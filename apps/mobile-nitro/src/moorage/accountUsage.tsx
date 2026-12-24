import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  type AccountUsage,
  type AccountUsageLevel,
  accountUsageForInstance,
  accountUsageForModel,
} from "@t3tools/shared/moorageAccountUsage";
import { remainingPercent, usageLimitDisplayPercent } from "@t3tools/shared/usageLimits";
import { msg } from "gt-i18n";
import { View } from "nitro-ui-renderer";

import type { MessageResolver } from "../i18n/messages.ts";
import { useProviderColors } from "../features/usage/usageColors.ts";
import { usageProviderKind } from "../features/usage/usageProviders.ts";
import { useTheme } from "../ui/theme.ts";

type UsageConfig =
  | {
      readonly providers: ReadonlyArray<ServerProvider>;
      readonly usageLimitSources?: UsageLimitSourceSnapshots | undefined;
    }
  | null
  | undefined;

/** The account an instance spends, narrowed to one model, or to every model's limits with null. */
export function accountUsageFromConfig(
  config: UsageConfig,
  instanceId: ProviderInstanceId,
  model: string | null,
  now: number,
): AccountUsage | null {
  if (!config) return null;
  return accountUsageForInstance({
    instanceId,
    model,
    providers: config.providers,
    sources: config.usageLimitSources ?? [],
    now,
  });
}

/** What a row needs to draw an account's bar, kept small so list rows compare cheaply. */
export type UsageMark = {
  readonly left: number;
  readonly level: AccountUsageLevel;
  readonly color: string | null;
};

export function usageMark(usage: AccountUsage | null | undefined): UsageMark | null {
  if (!usage?.tightest) return null;
  return {
    left: remainingPercent(usage.tightest),
    level: usage.level,
    color: normalizeProviderAccentColor(usage.account.accentColor) ?? null,
  };
}

export const sameUsageMark = (left: UsageMark | null, right: UsageMark | null) =>
  left?.left === right?.left && left?.level === right?.level && left?.color === right?.color;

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

/** A thin bar of what's left, pinned to the bottom of its parent. */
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
      <View layout={{ flex: props.mark.left }} style={{ background: color, cornerRadius: 1.5 }} />
      <View layout={{ flex: 100 - props.mark.left }} />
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

/** What's left of the limit that runs out first for one model, beside it in the model sheet. */
export function modelUsageLabel(
  usage: AccountUsage | undefined,
  model: string,
  now: number,
  showUsed: boolean,
  m: MessageResolver,
): { readonly text: string; readonly level: AccountUsageLevel } | null {
  if (!usage) return null;
  const narrowed = accountUsageForModel(usage.account, model, now);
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
