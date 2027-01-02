import { useAtomValue } from "@effect/atom-react";
import {
  type MainServerMatter,
  mainServerMatterText,
} from "@t3tools/client-runtime/moorage-main-server";
import { createMainServerMatters } from "@t3tools/client-runtime/state/moorage-main-server";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../components/ui/AppText";
import { Button } from "../components/ui/Button";
import * as Dialog from "../components/ui/Dialog";
import { connectionAtomRuntime } from "../connection/runtime";
import { SettingsSection } from "../features/settings/components/SettingsSection";
import { appAtomRegistry } from "../state/atom-registry";
import { environmentPresentations } from "../state/presentation";
import { serverEnvironment } from "../state/server";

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
    if (problem !== null) Dialog.alert(problem.title, problem.detail);
  };
  return (
    <View className="gap-3 px-4 py-3">
      <View className="gap-1">
        <Text className="text-base font-medium text-foreground">{title}</Text>
        {lines.map((line) => (
          <Text key={line} className="text-sm text-foreground-muted">
            {line}
          </Text>
        ))}
      </View>
      {answers.map(({ environmentId, label }) => (
        <Button
          key={environmentId}
          size="compact"
          label={label}
          disabled={working || !mayAnswer}
          onPress={() => void choose(environmentId)}
        />
      ))}
    </View>
  );
}

/**
 * What only a person can say about the main server, as on the web. Nothing when all agree. Lists that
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
