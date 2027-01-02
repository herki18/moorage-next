import { toServerClock } from "@t3tools/client-runtime/clock";
import { BACKUPS_NOTE, BACKUPS_TITLE, backupPlaces } from "@t3tools/client-runtime/moorage-backups";
import type { MoorageBackupStatus } from "@t3tools/contracts/moorageBackups";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { TextBlock } from "../features/settings/controls.tsx";
import { GroupedSection } from "../ui/Grouped.tsx";
import { useMinuteMs } from "./useServerUpdateActions.ts";

/** Where the lists of the main server are backed up. */
export function BackupsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly status: MoorageBackupStatus;
}) {
  const { environmentId, label, status } = props;
  const now = toServerClock(environmentId, useMinuteMs());
  return (
    <GroupedSection separated title={BACKUPS_TITLE} footer={BACKUPS_NOTE}>
      {backupPlaces(status, label, now).map(({ key, title, text, folder, failing }) => (
        <TextBlock
          key={key}
          title={title}
          lines={[text, folder]}
          {...(failing ? { tone: "danger" as const } : {})}
        />
      ))}
    </GroupedSection>
  );
}
