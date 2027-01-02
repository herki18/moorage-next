import { useAtomValue } from "@effect/atom-react";
import {
  type MainServerMatter,
  mainServerMatterText,
} from "@t3tools/client-runtime/moorage-main-server";
import { createMainServerMatters } from "@t3tools/client-runtime/state/moorage-main-server";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { View } from "nitro-ui-renderer";
import { useState } from "react";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { TextBlock } from "../features/settings/controls.tsx";
import { useMessages } from "../i18n/messages.ts";
import { environmentPresentations } from "../state/environments.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { serverEnvironment } from "../state/server.ts";
import { Button } from "../ui/Button.tsx";
import { GroupedSection } from "../ui/Grouped.tsx";
import { alert } from "../ui/uikit.ts";

const { mattersAtom, permissionAtom, answer } = createMainServerMatters({
  runtime: connectionAtomRuntime,
  registry: appAtomRegistry,
  presentationsAtom: environmentPresentations.presentationsAtom,
  configValueAtom: serverEnvironment.configValueAtom,
});

function MatterRow({ matter }: { readonly matter: MainServerMatter }) {
  const m = useMessages();
  const [working, setWorking] = useState(false);
  const server = matter.kind === "ask" ? matter.servers[0] : matter.server;
  const mayAnswer = useAtomValue(permissionAtom(server.environmentId));
  const { title, lines, answers } = mainServerMatterText(matter, m);
  const choose = async (environmentId: EnvironmentId) => {
    setWorking(true);
    const problem = await answer(matter, environmentId, m);
    setWorking(false);
    if (problem !== null) alert(problem.title, problem.detail);
  };
  return (
    <View>
      <TextBlock title={title} lines={lines} />
      <View
        layout={{
          alignItems: "flex-start",
          gap: 10,
          paddingLeft: 18,
          paddingRight: 18,
          paddingBottom: 14,
        }}
      >
        {answers.map(({ environmentId, label }) => (
          <Button
            key={environmentId}
            label={label}
            disabled={working || !mayAnswer}
            onPress={() => void choose(environmentId)}
          />
        ))}
      </View>
    </View>
  );
}

/**
 * What only a person can say about the main server, as on the web. Nothing when all agree. Lists that
 * are kept and not used are no question, so they have a place of their own, below the rest.
 */
export function MainServerMatters({ unused = false }: { readonly unused?: boolean }) {
  const m = useMessages();
  const matters = useAtomValue(mattersAtom).filter(({ kind }) => (kind === "kept") === unused);
  if (matters.length === 0) return null;
  return (
    <GroupedSection title={unused ? m(msg("Lists not in use")) : m(msg("Main server"))}>
      {matters.map((matter) => (
        <MatterRow key={matter.key} matter={matter} />
      ))}
    </GroupedSection>
  );
}
