import { useGT } from "gt-react-native";
import { View } from "react-native";

import { SymbolView } from "../components/ui/AppSymbol";
import { NavigationRow } from "../components/ui/NavigationRow";
import type { useProjectsToGet } from "./projectStart";

/** The Projects a new task can start in although their code is not on a computer yet. */
export function ProjectsToGetCard({
  shown,
  startingSlug,
  pick,
  disabled,
}: ReturnType<typeof useProjectsToGet> & { readonly disabled: boolean }) {
  const gt = useGT();
  if (shown.length === 0) return null;
  return (
    <View collapsable={false} className="overflow-hidden rounded-[24px] bg-grouped-card">
      {shown.map((project) => (
        <NavigationRow
          key={project.slug}
          className="bg-grouped-card"
          title={project.name}
          titleClassName="font-t3-bold"
          subtitle={project.slug === startingSlug ? gt`Starting…` : gt`Gets its code first`}
          disabled={disabled || startingSlug !== null}
          onPress={() => pick(project)}
          leading={
            <SymbolView
              name="arrow.down.circle"
              size={20}
              tintColorClassName="accent-icon-muted"
              type="monochrome"
            />
          }
        />
      ))}
    </View>
  );
}
