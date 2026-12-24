import { LISTED_SKILL_RISKS, newSkillRisks } from "@t3tools/client-runtime/moorage-skills";
import type { MoorageSkillFile } from "@t3tools/contracts/moorageSkills";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../components/ui/AppText";
import { Button } from "../components/ui/Button";

const SHOWN_AT_FIRST = 5;

interface Found {
  readonly text: string;
  readonly path: string;
}

/** Only ever text: an address here must not open by a tap. */
function FoundList({
  title,
  found,
}: {
  readonly title: string;
  readonly found: ReadonlyArray<Found>;
}) {
  const gt = useGT();
  const [all, setAll] = useState(false);
  if (found.length === 0) return null;
  const left = all ? 0 : found.length - SHOWN_AT_FIRST;
  return (
    <View className="gap-2 rounded-2xl border border-warning-border bg-warning px-3.5 py-3">
      <Text className="text-sm font-t3-semibold text-warning-foreground">{title}</Text>
      {(all ? found : found.slice(0, SHOWN_AT_FIRST)).map(({ text, path }) => (
        <View key={text} className="gap-0.5">
          <Text selectable className="font-mono text-xs leading-5 text-warning-foreground">
            {text}
          </Text>
          <Text className="text-2xs text-warning-foreground">{path}</Text>
        </View>
      ))}
      {left > 0 ? (
        <Button
          size="compact"
          label={gt({ context: "found addresses or lines" })`${{ count: left }} more`}
          onPress={() => setAll(true)}
        />
      ) : found.length >= LISTED_SKILL_RISKS ? (
        <Text className="text-xs text-warning-foreground">
          <T>There may be more in the files. The list ends here.</T>
        </Text>
      ) : null}
    </View>
  );
}

/** What to read first in a suggestion. Says nothing where nothing is found: that proves nothing. */
export function SkillRisks({
  before,
  after,
}: {
  readonly before: ReadonlyArray<MoorageSkillFile>;
  readonly after: ReadonlyArray<MoorageSkillFile>;
}) {
  const gt = useGT();
  const { addresses, commands } = newSkillRisks(before, after);
  return (
    <>
      <FoundList
        title={gt`New lines that download or install something`}
        found={commands.map(({ line, path }) => ({ text: line, path }))}
      />
      <FoundList
        title={gt`New web addresses`}
        found={addresses.map(({ address, path }) => ({ text: address, path }))}
      />
    </>
  );
}
