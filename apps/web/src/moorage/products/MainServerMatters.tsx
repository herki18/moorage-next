import { useAtomValue } from "@effect/atom-react";
import {
  type MainServerMatter,
  mainServerMatterText,
} from "@t3tools/client-runtime/moorage-main-server";
import { createMainServerMatters } from "@t3tools/client-runtime/state/moorage-main-server";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";

const { mattersAtom, permissionAtom, answer } = createMainServerMatters({
  runtime: connectionAtomRuntime,
  registry: appAtomRegistry,
  presentationsAtom: environmentPresentations.presentationsAtom,
  configValueAtom: serverEnvironment.configValueAtom,
});

function MatterRow({ matter }: { readonly matter: MainServerMatter }) {
  const gt = useGT();
  const m = useMessages();
  const [working, setWorking] = useState(false);
  const server = matter.kind === "ask" ? matter.servers[0] : matter.server;
  const mayAnswer = useAtomValue(permissionAtom(server.environmentId));
  const { title, lines, answers } = mainServerMatterText(matter, m);
  const choose = async (environmentId: EnvironmentId) => {
    setWorking(true);
    const problem = await answer(matter, environmentId, m);
    setWorking(false);
    if (problem !== null)
      toastManager.add({ type: "error", title: problem.title, description: problem.detail });
  };
  return (
    <SettingsRow
      title={title}
      description={lines.map((line) => (
        <span key={line} className="block">
          {line}
        </span>
      ))}
    >
      <div className="mt-3 mb-2 flex flex-wrap gap-2">
        {answers.map(({ environmentId, label }) => (
          <Button
            key={environmentId}
            size="sm"
            variant="outline"
            disabled={working || !mayAnswer}
            title={
              mayAnswer
                ? undefined
                : gt`This app is not allowed to change settings on ${{ server: server.label }}.`
            }
            onClick={() => void choose(environmentId)}
          >
            {label}
          </Button>
        ))}
      </div>
    </SettingsRow>
  );
}

/**
 * What only a person can say about the main server. Nothing when all agree. Lists that
 * are kept and not used are no question, so they have a place of their own, below the rest.
 */
export function MainServerMatters({ unused = false }: { readonly unused?: boolean }) {
  const gt = useGT();
  const matters = useAtomValue(mattersAtom).filter(({ kind }) => (kind === "kept") === unused);
  if (matters.length === 0) return null;
  return (
    <SettingsSection title={unused ? gt`Lists not in use` : gt`Main server`}>
      {matters.map((matter) => (
        <MatterRow key={matter.key} matter={matter} />
      ))}
    </SettingsSection>
  );
}
