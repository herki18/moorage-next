import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  type AccountUsage,
  accountUsageForInstance,
  accountUsageForModel,
} from "@t3tools/shared/moorageAccountUsage";
import { remainingPercent, usageLimitDisplayPercent } from "@t3tools/shared/usageLimits";
import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import Svg, { Circle } from "react-native-svg";
import { useResolveClassNames } from "uniwind";

import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { AccountLimits } from "../../features/usage/UsageLimitsSection";
import { usageProviderKind, useProviderColors } from "../../features/usage/usageProviders";
import { usageLimitsShowUsedAtom } from "../../state/preferences";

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

function useLimitColor(usage: AccountUsage | null | undefined): string | undefined {
  const providerColors = useProviderColors();
  const warning = StyleSheet.flatten(useResolveClassNames("bg-amber-500"))?.backgroundColor;
  const danger = StyleSheet.flatten(useResolveClassNames("bg-red-500"))?.backgroundColor;
  if (!usage) return undefined;
  if (usage.level === "out") return typeof danger === "string" ? danger : undefined;
  if (usage.level === "low") return typeof warning === "string" ? warning : undefined;
  const kind = usageProviderKind(usage.account.driver);
  return (
    normalizeProviderAccentColor(usage.account.accentColor) ??
    (kind ? providerColors[kind] : undefined)
  );
}

const leftOf = (usage: AccountUsage) => (usage.tightest ? remainingPercent(usage.tightest) : 100);

/** A ring around the model button's icon for what's left on the account it spends. */
export function UsageRing(props: {
  readonly usage: AccountUsage | null;
  readonly size: number;
  readonly children: ReactNode;
}) {
  const { usage, size } = props;
  const color = useLimitColor(usage);
  const track = StyleSheet.flatten(useResolveClassNames("bg-foreground"))?.backgroundColor;
  if (!usage?.tightest) return props.children;
  const ring = size + 8;
  const stroke = 2;
  const radius = (ring - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const left = leftOf(usage);
  return (
    <View style={{ width: size, height: size }} className="items-center justify-center">
      <Svg
        width={ring}
        height={ring}
        accessible={false}
        pointerEvents="none"
        style={{ position: "absolute", left: -4, top: -4, transform: [{ rotate: "-90deg" }] }}
      >
        <Circle
          cx={ring / 2}
          cy={ring / 2}
          r={radius}
          stroke={typeof track === "string" ? track : undefined}
          strokeOpacity={0.12}
          strokeWidth={stroke}
          fill="none"
        />
        {left > 0 ? (
          <Circle
            cx={ring / 2}
            cy={ring / 2}
            r={radius}
            stroke={color}
            strokeWidth={stroke}
            strokeLinecap="round"
            strokeDasharray={`${(circumference * left) / 100} ${circumference}`}
            fill="none"
          />
        ) : (
          <Circle
            cx={ring / 2}
            cy={ring / 2}
            r={radius}
            stroke={color}
            strokeWidth={stroke}
            fill="none"
          />
        )}
      </Svg>
      {props.children}
    </View>
  );
}

/** In the model sheet's account column: a bar of what's left and a dot when low or out. */
export function RailAccountUsage({ usage }: { readonly usage: AccountUsage | undefined }) {
  const color = useLimitColor(usage);
  if (!usage?.tightest) return null;
  return (
    <>
      <View
        pointerEvents="none"
        className="absolute inset-x-[10px] bottom-[4px] h-[3px] flex-row overflow-hidden rounded-full bg-foreground/10"
      >
        <View
          className="h-full rounded-full"
          style={{ flex: leftOf(usage), backgroundColor: color }}
        />
        <View style={{ flex: 100 - leftOf(usage) }} />
      </View>
      {usage.level === "ok" ? null : (
        <View
          pointerEvents="none"
          className={cn(
            "absolute top-[5px] right-[5px] size-[7px] rounded-full",
            usage.level === "low" ? "bg-amber-500" : "bg-red-500",
          )}
        />
      )}
    </>
  );
}

const LEVEL_TEXT = {
  ok: "text-foreground-muted",
  low: "text-amber-500",
  out: "text-red-500",
} as const;

/** What's left of the limit that runs out first for one model, beside it in the model sheet. */
export function ModelRowUsage(props: {
  readonly usage: AccountUsage | undefined;
  readonly model: string;
  readonly now: number;
}) {
  const gt = useGT();
  const showUsed = useAtomValue(usageLimitsShowUsedAtom) === true;
  if (!props.usage) return null;
  const usage = accountUsageForModel(props.usage.account, props.model, props.now);
  const window = usage.tightest;
  if (!window) return null;
  const remaining = remainingPercent(window);
  const limit = window.label;
  return (
    <Text className={cn("shrink-0 text-xs tabular-nums", LEVEL_TEXT[usage.level])}>
      {showUsed
        ? gt`${{ limit }} ${{ used: usageLimitDisplayPercent(remaining, true) }}% used`
        : gt`${{ limit }} ${{ remaining }}%`}
    </Text>
  );
}

/** The selected account's name, plan and limits, at the top of its models. */
export function SheetAccountLimits(props: { readonly usage: AccountUsage; readonly now: number }) {
  const { account } = props.usage;
  const driverLabel = providerClients.get(account.driver)?.label ?? account.driver;
  // Named like the composer's usage limits panel names it.
  const instanceLabel = account.instanceId
    ? account.displayName?.trim() ||
      (String(account.instanceId) !== String(account.driver) ? account.instanceId : driverLabel)
    : account.label;
  return (
    <View className="mx-[8px] mb-[6px] overflow-hidden rounded-xl bg-grouped-card">
      <AccountLimits
        dense
        first
        driver={account.driver}
        accentColor={account.accentColor}
        label={driverLabel}
        instanceLabel={instanceLabel}
        detail={account.plan}
        limits={account.limits}
        now={props.now}
      />
    </View>
  );
}
