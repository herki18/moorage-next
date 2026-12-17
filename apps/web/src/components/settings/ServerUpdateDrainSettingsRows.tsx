import {
  AUTOMATIC_UPDATE_DRAIN_WAIT_OPTIONS,
  UPDATE_DRAIN_LIMIT_OPTIONS,
} from "@t3tools/client-runtime/state/server";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { part, plural, useGT } from "gt-react";

import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingResetButton, SettingsRow } from "./settingsLayout";

const WAIT_KEYS = ["automaticUpdateDrainAfterMinutes"] as const;
const LIMIT_KEYS = ["updateDrainLimitMinutes"] as const;

function formatMinutesOption(minutes: number | null, gt: ReturnType<typeof useGT>): string {
  if (minutes === null) return gt`Never`;
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return gt`${plural({ count: hours }, { one: part`${{ count: hours }} hour`, other: part`${{ count: hours }} hours` })}`;
  }
  return gt`${plural({ count: minutes }, { one: part`${{ count: minutes }} minute`, other: part`${{ count: minutes }} minutes` })}`;
}

export function ServerUpdateDrainSettingsRows({
  automaticUpdatesEnabled,
  drainAfterMinutes,
  drainLimitMinutes,
  onChangeDrainAfterMinutes,
  onChangeDrainLimitMinutes,
}: {
  readonly automaticUpdatesEnabled: boolean;
  readonly drainAfterMinutes: number | null;
  readonly drainLimitMinutes: number;
  readonly onChangeDrainAfterMinutes: (minutes: number | null) => void;
  readonly onChangeDrainLimitMinutes: (minutes: number) => void;
}) {
  const gt = useGT();
  const waitSelectValue = drainAfterMinutes === null ? "never" : String(drainAfterMinutes);
  const limitSelectValue = String(drainLimitMinutes);

  const waitOptions: ReadonlyArray<number | null> = AUTOMATIC_UPDATE_DRAIN_WAIT_OPTIONS.includes(
    drainAfterMinutes as (typeof AUTOMATIC_UPDATE_DRAIN_WAIT_OPTIONS)[number],
  )
    ? AUTOMATIC_UPDATE_DRAIN_WAIT_OPTIONS
    : [...AUTOMATIC_UPDATE_DRAIN_WAIT_OPTIONS, drainAfterMinutes];

  const limitOptions: ReadonlyArray<number> = UPDATE_DRAIN_LIMIT_OPTIONS.includes(
    drainLimitMinutes as (typeof UPDATE_DRAIN_LIMIT_OPTIONS)[number],
  )
    ? UPDATE_DRAIN_LIMIT_OPTIONS
    : [...UPDATE_DRAIN_LIMIT_OPTIONS, drainLimitMinutes];

  return (
    <>
      <SettingsRow
        serverScoped
        settingKeys={WAIT_KEYS}
        title={gt`If work never stops, finish work and update after`}
        description={
          automaticUpdatesEnabled
            ? gt`Once a downloaded update has waited this long, hold new turns so running work can finish and the server can update.`
            : gt`Turn on automatic updates to finish work and update on a timer.`
        }
        resetAction={
          drainAfterMinutes !== DEFAULT_UNIFIED_SETTINGS.automaticUpdateDrainAfterMinutes ? (
            <SettingResetButton
              ariaLabel={gt`Reset automatic update drain wait to default`}
              onClick={() =>
                onChangeDrainAfterMinutes(DEFAULT_UNIFIED_SETTINGS.automaticUpdateDrainAfterMinutes)
              }
            />
          ) : null
        }
        control={
          <Select
            disabled={!automaticUpdatesEnabled}
            value={waitSelectValue}
            onValueChange={(next) => {
              if (next === null) return;
              if (next === "never") {
                onChangeDrainAfterMinutes(null);
                return;
              }
              const parsed = Number.parseInt(next, 10);
              if (Number.isInteger(parsed) && parsed >= 1) {
                onChangeDrainAfterMinutes(parsed);
              }
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Automatic update drain wait`}>
              <SelectValue>{() => formatMinutesOption(drainAfterMinutes, gt)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {waitOptions.map((option) => {
                const value = option === null ? "never" : String(option);
                return (
                  <SelectItem key={value} hideIndicator value={value}>
                    {formatMinutesOption(option, gt)}
                  </SelectItem>
                );
              })}
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={LIMIT_KEYS}
        title={gt`Time limit while draining`}
        description={gt`Install anyway after this time if a turn is still running; cut turns continue on the new version.`}
        resetAction={
          drainLimitMinutes !== DEFAULT_UNIFIED_SETTINGS.updateDrainLimitMinutes ? (
            <SettingResetButton
              ariaLabel={gt`Reset update drain time limit to default`}
              onClick={() =>
                onChangeDrainLimitMinutes(DEFAULT_UNIFIED_SETTINGS.updateDrainLimitMinutes)
              }
            />
          ) : null
        }
        control={
          <Select
            value={limitSelectValue}
            onValueChange={(next) => {
              if (next === null) return;
              const parsed = Number.parseInt(next, 10);
              if (Number.isInteger(parsed) && parsed >= 1) {
                onChangeDrainLimitMinutes(parsed);
              }
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Time limit while draining`}>
              <SelectValue>{() => formatMinutesOption(drainLimitMinutes, gt)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {limitOptions.map((option) => (
                <SelectItem key={option} hideIndicator value={String(option)}>
                  {formatMinutesOption(option, gt)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
    </>
  );
}
