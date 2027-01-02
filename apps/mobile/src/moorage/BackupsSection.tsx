import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { BACKUPS_NOTE, BACKUPS_TITLE, backupPlaces } from "@t3tools/client-runtime/moorage-backups";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { View } from "react-native";

import { AppText as Text } from "../components/ui/AppText";
import { SettingsSection } from "../features/settings/components/SettingsSection";
import { cn } from "../lib/cn";
import { useNowMinuteMs } from "../lib/clock";
import { backupsAtomOf } from "./backups";
import { workHomeAtom } from "./products";

/** Where the lists of the main server are backed up. Nothing on the page of any other server. */
export function BackupsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const { environmentId, label } = props;
  const isMainServer = useAtomValue(workHomeAtom) === environmentId;
  const status = useAtomValue(backupsAtomOf(isMainServer ? environmentId : null));
  const now = toServerClock(environmentId, useNowMinuteMs(status !== null));
  if (status === null) return null;
  return (
    <SettingsSection separated title={BACKUPS_TITLE} footer={BACKUPS_NOTE}>
      {backupPlaces(status, label, now).map(({ key, title, text, folder, failing }) => (
        <View key={key} className="gap-1 p-4">
          <Text className="font-t3-medium text-base text-foreground">{title}</Text>
          <Text
            className={cn("text-sm", failing ? "text-danger-foreground" : "text-foreground-muted")}
          >
            {text}
          </Text>
          {folder === null ? null : (
            <Text selectable className="text-xs text-foreground-muted">
              {folder}
            </Text>
          )}
        </View>
      ))}
    </SettingsSection>
  );
}
