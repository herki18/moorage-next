import { toServerClock } from "@t3tools/client-runtime/clock";
import { BACKUPS_NOTE, BACKUPS_TITLE, backupPlaces } from "@t3tools/client-runtime/moorage-backups";

import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { useNowMinute } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";
import { useBackups } from "./backups";
import type { ProductsHome } from "./store";

/** Where the lists of this server are backed up, and what is wrong with that. */
export function BackupsSection({ home }: { readonly home: ProductsHome }) {
  const minute = Date.parse(`${useNowMinute()}:00Z`);
  const status = useBackups(home.connected ? (home.server?.id ?? null) : null);
  if (status === null || home.server === null) return null;
  const now = toServerClock(home.server.id, minute);
  return (
    <SettingsSection title={BACKUPS_TITLE} description={BACKUPS_NOTE}>
      {backupPlaces(status, home.server.label, now).map(({ key, title, text, folder, failing }) => (
        <SettingsRow
          key={key}
          title={title}
          description={
            <>
              <span className={cn("block", failing && "text-warning-foreground")}>{text}</span>
              {folder === null ? null : (
                <span className="block font-mono text-2xs break-all select-text">{folder}</span>
              )}
            </>
          }
        />
      ))}
    </SettingsSection>
  );
}
