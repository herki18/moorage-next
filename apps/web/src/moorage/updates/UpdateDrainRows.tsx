/* oxlint-disable t3code/no-untranslated-copy -- Moorage Next's own copy, English only */
import {
  UPDATE_DRAIN_LIMIT_OPTIONS,
  UPDATE_DRAIN_WAIT_OPTIONS,
} from "@t3tools/client-runtime/moorage-server-update";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";

import { SettingResetButton, SettingsRow } from "~/components/settings/settingsLayout";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";

type DrainSettings = Pick<
  ServerSettings,
  "automaticServerUpdates" | "automaticUpdateDrainAfterMinutes" | "updateDrainLimitMinutes"
>;

function minutesLabel(minutes: number | null): string {
  if (minutes === null) return "Never";
  if (minutes % 60 !== 0) return minutes === 1 ? "1 minute" : `${minutes} minutes`;
  return minutes === 60 ? "1 hour" : `${minutes / 60} hours`;
}

function MinutesRow<Minutes extends number | null>({
  settingKey,
  title,
  description,
  value,
  options,
  disabled = false,
  onChange,
}: {
  readonly settingKey: "automaticUpdateDrainAfterMinutes" | "updateDrainLimitMinutes";
  readonly title: string;
  readonly description: string;
  readonly value: Minutes;
  readonly options: ReadonlyArray<Minutes>;
  readonly disabled?: boolean;
  readonly onChange: (minutes: Minutes) => void;
}) {
  const initial = DEFAULT_UNIFIED_SETTINGS[settingKey] as Minutes;
  return (
    <SettingsRow
      serverScoped
      settingKeys={[settingKey]}
      title={title}
      description={description}
      resetAction={
        value === initial ? null : (
          <SettingResetButton
            ariaLabel={`Reset “${title}” to default`}
            onClick={() => onChange(initial)}
          />
        )
      }
      control={
        <Select<Minutes>
          disabled={disabled}
          value={value}
          onValueChange={(next) => onChange(next as Minutes)}
        >
          <SelectTrigger size="sm" aria-label={title}>
            <SelectValue>{() => minutesLabel(value)}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {(options.includes(value) ? options : [...options, value]).map((option) => (
              <SelectItem key={String(option)} hideIndicator value={option}>
                {minutesLabel(option)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

export function UpdateDrainRows({
  settings,
  onChange,
}: {
  readonly settings: DrainSettings;
  readonly onChange: (patch: Partial<DrainSettings>) => void;
}) {
  return (
    <>
      <MinutesRow
        settingKey="updateDrainLimitMinutes"
        title="Time to finish work before an update"
        description="After Finish work, then update, agents get this long. Turns that still run are cut and go on after the update."
        value={settings.updateDrainLimitMinutes}
        options={UPDATE_DRAIN_LIMIT_OPTIONS}
        onChange={(updateDrainLimitMinutes) => onChange({ updateDrainLimitMinutes })}
      />
      <MinutesRow
        settingKey="automaticUpdateDrainAfterMinutes"
        title="Finish work by itself when an update has waited"
        description={
          settings.automaticServerUpdates
            ? "When agents never pause, the server stops starting new turns after this long, finishes the running ones and updates."
            : "Only with automatic updates on."
        }
        value={settings.automaticUpdateDrainAfterMinutes}
        options={UPDATE_DRAIN_WAIT_OPTIONS}
        disabled={!settings.automaticServerUpdates}
        onChange={(automaticUpdateDrainAfterMinutes) =>
          onChange({ automaticUpdateDrainAfterMinutes })
        }
      />
    </>
  );
}
