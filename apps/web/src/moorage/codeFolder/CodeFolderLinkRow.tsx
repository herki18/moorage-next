import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";

import { SettingsRow } from "~/components/settings/settingsLayout";
import { Button } from "~/components/ui/button";

export function CodeFolderLinkRow() {
  const gt = useGT();
  return (
    <SettingsRow
      title={gt`Code folder`}
      description={gt`Set each computer's code folder and host-folder layout in Environments.`}
      control={
        <Button size="sm" variant="outline" render={<Link to="/settings/connections" />}>
          <T>Open Environments</T>
        </Button>
      }
    />
  );
}
