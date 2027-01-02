import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import {
  refreshOldUsageLimits,
  usageReadingAge,
  usageReadingsSettledAtom,
} from "@t3tools/client-runtime/state/moorage-usage-refresh";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitsReport } from "@t3tools/contracts/providerUsageLimits";
import {
  type AccountUsage,
  accountUsageForModel,
  accountUsageReader,
  accountsInUseFirst,
} from "@t3tools/shared/moorageAccountUsage";
import { limitName } from "@t3tools/shared/moorageAccountUsageCopy";
import { remainingPercent, usageLimitDisplayPercent } from "@t3tools/shared/usageLimits";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, use, useEffect } from "react";
import { StyleSheet, View } from "react-native";
import Svg, { Circle } from "react-native-svg";
import { useResolveClassNames } from "uniwind";

import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { AccountLimits } from "../../features/usage/UsageLimitsSection";
import { usageProviderKind, useProviderColors } from "../../features/usage/usageProviders";
import { useNowMinuteMs } from "../../lib/clock";
import { usageLimitsShowUsedAtom } from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";

/** Each account's shared limits, by the instance that spends it. */
export function useAccountUsages(
  environmentId: EnvironmentId | null,
  instanceIds: ReadonlyArray<string>,
  now: number,
): ReadonlyMap<string, AccountUsage> {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const usages = new Map<string, AccountUsage>();
  if (!environmentId) return usages;
  const read = accountUsageReader({ presentations, environmentId, now });
  for (const instanceId of instanceIds) {
    const usage = read(ProviderInstanceId.make(instanceId), null);
    if (usage) usages.set(instanceId, usage);
  }
  return usages;
}

/** Checks old limits when the model sheet opens. The numbers change in place. */
export function useRefreshUsageOnOpen(environmentId: EnvironmentId | null): void {
  const registry = use(RegistryContext);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the sheet mounts when a person opens it, from several screens; asks the server for new limits then
  useEffect(() => {
    if (!environmentId) return;
    void refreshOldUsageLimits({
      registry,
      presentationsAtom: environmentPresentations.presentationsWithProvidersAtom,
      refreshProviders: serverEnvironment.refreshProviders,
      environmentId,
    });
  }, [registry, environmentId]);
}

/** The limits of the account and model the next message spends. */
export function useSelectionUsage(
  environmentId: EnvironmentId | undefined,
  selection: ModelSelection | null,
): { readonly usage: AccountUsage | null; readonly now: number } {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const now = useNowMinuteMs();
  if (!environmentId || !selection) return { usage: null, now };
  const read = accountUsageReader({ presentations, environmentId, now });
  return { usage: read(selection.instanceId, selection.model), now };
}

/**
 * What's left on an account as a screen reader says it, with the reset once it is low, or always
 * in the account column.
 */
export function useAccountUsageLabel() {
  const gt = useGT();
  const m = useMessages();
  const showUsed = useAtomValue(usageLimitsShowUsedAtom) === true;
  return (
    usage: AccountUsage | null | undefined,
    now: number,
    alwaysReset = false,
  ): string | null => {
    const window = usage?.tightest;
    if (!usage || !window) return null;
    const remaining = remainingPercent(window);
    return [
      limitName(window, m),
      showUsed
        ? gt`${{ used: usageLimitDisplayPercent(remaining, true) }}% used`
        : gt`${{ remaining }}% left`,
      usage.level === "ok" && !alwaysReset ? null : formatResetsIn(window, now, m),
    ]
      .filter(Boolean)
      .join(", ");
  };
}

/** What a screen reader says is left of the limit that runs out first for one model. */
export function useModelUsageLabel() {
  const label = useAccountUsageLabel();
  return (usage: AccountUsage | undefined, model: string, now: number) =>
    usage ? label(accountUsageForModel(usage, model, now), now) : null;
}

/** The accounts of the usage limits card, the one in use first, with the model sheet's numbers. */
export function useAccountsInUseFirst(
  report: UsageLimitsReport,
  environmentId: EnvironmentId,
  selection: ModelSelection,
) {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const now = useNowMinuteMs();
  return {
    accounts: accountsInUseFirst({ presentations, environmentId, now }, selection, report.accounts),
    now,
  };
}

export function InUseBadge() {
  const gt = useGT();
  return (
    <View className="shrink-0 rounded-md bg-foreground/[0.07] px-1.5 py-0.5">
      <Text className="text-3xs font-t3-semibold text-foreground-muted">
        {gt({ context: "the account the selected model runs on" })`In use`}
      </Text>
    </View>
  );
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

/** How far a mark is filled; a used-up account's is full, in the danger color. */
function useMarkFill(usage: AccountUsage | null | undefined): number {
  const showUsed = useAtomValue(usageLimitsShowUsedAtom) === true;
  if (!usage?.tightest) return 0;
  if (usage.level === "out") return 100;
  return usageLimitDisplayPercent(remainingPercent(usage.tightest), showUsed);
}

/** A ring around the model button's icon for what's left on the account it spends. */
export function UsageRing(props: {
  readonly usage: AccountUsage | null;
  readonly size: number;
  readonly children: ReactNode;
}) {
  const { usage, size } = props;
  const color = useLimitColor(usage);
  const fill = useMarkFill(usage);
  const track = StyleSheet.flatten(useResolveClassNames("bg-foreground"))?.backgroundColor;
  if (!usage?.tightest) return props.children;
  const ring = size + 8;
  const stroke = 2;
  const radius = (ring - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  return (
    // The icon may carry an initials tab on its right, so the ring sits on the logo's own corner.
    <View>
      <Svg
        width={ring}
        height={ring}
        accessible={false}
        pointerEvents="none"
        style={{ position: "absolute", left: -4, bottom: -4, transform: [{ rotate: "-90deg" }] }}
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
        {fill > 0 ? (
          <Circle
            cx={ring / 2}
            cy={ring / 2}
            r={radius}
            stroke={color}
            strokeWidth={stroke}
            strokeLinecap={fill < 100 ? "round" : "butt"}
            strokeDasharray={`${(circumference * fill) / 100} ${circumference}`}
            fill="none"
          />
        ) : null}
      </Svg>
      {props.children}
    </View>
  );
}

/**
 * How visible an account's icon is in the column: a used-up one steps back. `strong` is the selected
 * one and those with initials, which must stay readable.
 */
export const railIconOpacity = (usage: AccountUsage | undefined, strong: boolean) =>
  usage?.level === "out" ? (strong ? 0.72 : 0.4) : strong ? 1 : 0.72;

/** In the model sheet's account column: a bar of what's left and a dot when low or out. */
export function RailAccountUsage({ usage }: { readonly usage: AccountUsage | undefined }) {
  const color = useLimitColor(usage);
  const fill = useMarkFill(usage);
  if (!usage?.tightest) return null;
  return (
    <>
      <View
        pointerEvents="none"
        className="absolute inset-x-[10px] bottom-[4px] h-[3px] flex-row overflow-hidden rounded-full bg-foreground/10"
      >
        <View className="h-full rounded-full" style={{ flex: fill, backgroundColor: color }} />
        <View style={{ flex: 100 - fill }} />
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
  low: "text-warning-foreground",
  out: "text-danger-foreground",
} as const;

/** What's left of the limit that runs out first for one model, beside it in the model sheet. */
export function ModelRowUsage(props: {
  readonly usage: AccountUsage | undefined;
  readonly model: string;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const showUsed = useAtomValue(usageLimitsShowUsedAtom) === true;
  if (!props.usage) return null;
  const usage = accountUsageForModel(props.usage, props.model, props.now);
  const window = usage.tightest;
  if (!window) return null;
  const remaining = remainingPercent(window);
  const limit = limitName(window, m);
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
  const m = useMessages();
  const settled = useAtomValue(usageReadingsSettledAtom);
  const age = settled ? usageReadingAge(props.usage, props.now, m) : null;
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
        limits={props.usage.limits}
        pickerLevels
        now={props.now}
        footer={age ? <Text className="text-xs text-foreground-tertiary">{age}</Text> : null}
      />
    </View>
  );
}
