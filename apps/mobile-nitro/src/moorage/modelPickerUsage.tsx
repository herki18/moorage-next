import { useAtomValue } from "@effect/atom-react";
import {
  refreshOldUsageLimits,
  usageReadingAge,
  usageReadingsSettledAtom,
} from "@t3tools/client-runtime/state/moorage-usage-refresh";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type AccountUsage, accountUsageReader } from "@t3tools/shared/moorageAccountUsage";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import type { ModelOption } from "../features/modelPicker/modelOptions.ts";
import { AccountLimits } from "../features/thread/ComposerUsageLimits.tsx";
import { useNowMinuteMs } from "../features/usage/UsageLimits.tsx";
import { useMessages } from "../i18n/messages.ts";
import { environmentPresentations } from "../state/environments.ts";
import { preferencesAtom } from "../state/preferences.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { serverEnvironment } from "../state/server.ts";
import { useTheme } from "../ui/theme.ts";
import {
  type ModelUsage,
  modelUsageLabel,
  sameUsageMark,
  spokenUsage,
  UsageBar,
  UsageDot,
  type UsageMark,
  usageLevelColor,
  usageMark,
} from "./accountUsage.tsx";

/** What the model sheet's rail shows and says about an account, beside its name. */
export interface RailUsage {
  readonly mark: UsageMark | null;
  /** The account's plan, what's left on it and whether the selected model runs on it. */
  readonly spoken: string;
}

export type { ModelUsage };

export interface AccountCard {
  readonly usage: AccountUsage;
  readonly environmentId: EnvironmentId;
  readonly now: number;
  /** How old the numbers are, once the sheet could not get newer ones. */
  readonly age: string | null;
  /** What the card shows, so an unchanged account keeps its row. */
  readonly signature: string;
}

export const sameRailUsage = (left: RailUsage | null, right: RailUsage | null) =>
  left?.spoken === right?.spoken && sameUsageMark(left?.mark ?? null, right?.mark ?? null);

export const sameModelUsage = (left: ModelUsage | null, right: ModelUsage | null) =>
  left?.text === right?.text && left?.level === right?.level && left?.spoken === right?.spoken;

export const railAccessibilityTitle = (row: {
  readonly title: string;
  readonly usage: RailUsage | null;
}) => [row.title, row.usage?.spoken].filter(Boolean).join(", ");

/** What a screen reader says for a model's row. */
export const modelAccessibilityTitle = (row: {
  readonly option: ModelOption;
  readonly showProvider: boolean;
  readonly usage: ModelUsage | null;
}) =>
  [
    row.option.label,
    row.showProvider ? row.option.providerLabel : null,
    row.option.notice,
    row.usage?.spoken,
  ]
    .filter(Boolean)
    .join(", ");

/** Checks old limits when the model sheet opens. The numbers change in place. */
export function refreshUsageOnOpen(environmentId: EnvironmentId): void {
  void refreshOldUsageLimits({
    registry: appAtomRegistry,
    presentationsAtom: environmentPresentations.presentationsWithProvidersAtom,
    refreshProviders: serverEnvironment.refreshProviders,
    environmentId,
  });
}

/**
 * What's left on each account the model sheet lists. The sheet's React root outlives every opening,
 * so the time follows a clock, like the model button's.
 */
export function useModelPickerUsage(
  environmentId: EnvironmentId | null,
  groups: ReadonlyArray<{ readonly providerKey: string }>,
  selection: ModelSelection | null,
) {
  const m = useMessages();
  const showUsed = useAtomValue(preferencesAtom, (preferences) => preferences.usageLimitsShowUsed);
  const now = useNowMinuteMs();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const settled = useAtomValue(usageReadingsSettledAtom);
  const accounts = new Map<string, AccountUsage>();
  if (environmentId !== null) {
    const read = accountUsageReader({ presentations, environmentId, now });
    for (const { providerKey } of groups) {
      const usage = read(ProviderInstanceId.make(providerKey), null);
      if (usage) accounts.set(providerKey, usage);
    }
  }
  return {
    rail: (providerKey: string): RailUsage | null => {
      const usage = accounts.get(providerKey);
      if (!usage) return null;
      return {
        mark: usageMark(usage, showUsed),
        spoken: [
          usage.account.plan,
          spokenUsage(usage, now, showUsed, m, true),
          providerKey === selection?.instanceId
            ? m(msg({ context: "the account the selected model runs on" })`In use`)
            : null,
        ]
          .filter(Boolean)
          .join(", "),
      };
    },
    /** The row at the top of an account's models, in place of its heading. */
    card: (providerKey: string | undefined) => {
      const usage = providerKey === undefined ? undefined : accounts.get(providerKey);
      if (!usage || environmentId === null) return null;
      const age = settled ? usageReadingAge(usage, now, m) : null;
      const data: AccountCard = {
        usage,
        environmentId,
        now,
        age,
        signature: JSON.stringify([usage.account, usage.limits, showUsed, now, age]),
      };
      return { type: "account" as const, key: `account:${providerKey}`, data };
    },
    model: (option: ModelOption): ModelUsage | null =>
      modelUsageLabel(accounts.get(option.providerKey), option.selection.model, now, showUsed, m),
  };
}

export function RailUsageMarks(props: {
  readonly usage: RailUsage | null;
  readonly driver: string | null;
}) {
  const mark = props.usage?.mark ?? null;
  return (
    <>
      <UsageBar mark={mark} driver={props.driver} inset={10} bottom={4} />
      <UsageDot mark={mark} />
    </>
  );
}

export function ModelUsageText({ usage }: { readonly usage: ModelUsage | null }) {
  const theme = useTheme();
  if (usage === null) return null;
  return (
    <Text
      fontSize={12}
      color={usageLevelColor(usage.level, theme, theme.secondary)}
      numberOfLines={1}
      layout={{ flexShrink: 0 }}
    >
      {usage.text}
    </Text>
  );
}

/** The selected account's name, plan and limits, at the top of its models. */
export function AccountCardView(props: AccountCard) {
  const theme = useTheme();
  return (
    <View layout={{ paddingLeft: 8, paddingRight: 8, paddingBottom: 6 }}>
      <View style={{ background: theme.groupedCard, cornerRadius: 12, cornerCurve: "continuous" }}>
        <AccountLimits
          account={{ ...props.usage.account, limits: props.usage.limits }}
          environmentId={props.environmentId}
          now={props.now}
          trailing={null}
          pickerLevels
        />
        {props.age === null ? null : (
          <Text
            fontSize={12}
            color={theme.tertiary}
            layout={{ marginTop: -4, paddingLeft: 16, paddingRight: 16, paddingBottom: 16 }}
          >
            {props.age}
          </Text>
        )}
      </View>
    </View>
  );
}
