import { useGT } from "gt-react";

import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const AUTOMATIC = "automatic";
const COUNTS = [1, 2, 4, 6, 8, 12, 16];

/** Moorage Next: how many workers an agent's tests and builds start. */
export function AgentWorkersRow() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const { connectedEnvironments } = useSettingsScope();
  const { agentWorkers } = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const isMixed = useScopedSettingsMixed(["agentWorkers"]);
  if (
    connectedEnvironments.some(
      (environment) => environment.serverConfig?.environment.capabilities.agentWorkers !== true,
    )
  )
    return null;

  const label = (value: string | null) => {
    if (value === null) return gt({ context: "values differ across targets" })`Mixed`;
    if (value === AUTOMATIC) return gt`Automatic`;
    return value === "0" ? gt`No limit` : gt`At most ${{ workers: value }}`;
  };
  const counts =
    agentWorkers === null || agentWorkers === 0 || COUNTS.includes(agentWorkers)
      ? COUNTS
      : [...COUNTS, agentWorkers].sort((left, right) => left - right);

  return (
    <SettingsRow
      {...setting("agent-workers")}
      description={gt`How many workers a .NET build or test run, or a Rust test run, of an agent may start. Without a limit each starts one per processor thread, which overloads the computer when several agents test at once. Automatic uses a quarter of the threads. Applies to agents started after a change; terminals you open are not limited.`}
      serverScoped
      settingKeys={["agentWorkers"]}
      resetAction={
        isMixed || agentWorkers !== null ? (
          <SettingResetButton
            ariaLabel={gt`Reset workers for agents' tests and builds to default`}
            onClick={() => updateSettings({ agentWorkers: null })}
          />
        ) : null
      }
      control={
        <Select
          value={isMixed ? null : agentWorkers === null ? AUTOMATIC : String(agentWorkers)}
          onValueChange={(value) => {
            if (value !== null)
              updateSettings({ agentWorkers: value === AUTOMATIC ? null : Number(value) });
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-full sm:w-auto sm:min-w-40"
            aria-label={gt`Workers for agents' tests and builds`}
          >
            <SelectValue>{label}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {[AUTOMATIC, ...counts.map(String), "0"].map((value) => (
              <SelectItem key={value} value={value} hideIndicator>
                {label(value)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
