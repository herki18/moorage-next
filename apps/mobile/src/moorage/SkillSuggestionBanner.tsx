import { StackActions, useNavigation } from "@react-navigation/native";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { part, plural, T, useGT } from "gt-react-native";
import { Keyboard, Pressable, View } from "react-native";

import { SymbolView } from "../components/ui/AppSymbol";
import { AppText as Text } from "../components/ui/AppText";
import { useThreadSuggestions } from "./skillsServer";

/** Says in the thread that suggested a skill or a change that a person has to decide on it. */
export function SkillSuggestionBanner({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const waiting = useThreadSuggestions(environmentId, threadId);
  // The one just talked about. The next shows once it is decided, so the notice stays small.
  const [newest] = [...waiting].sort((left, right) => right.createdAt - left.createdAt);
  if (newest === undefined) return null;
  const { id, isNew, skillName: name } = newest;
  const count = waiting.length;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => {
        Keyboard.dismiss();
        navigation.dispatch(StackActions.push("Skill", { name, proposal: id }));
      }}
      className="mx-3 mb-2 min-h-11 flex-row items-center gap-3 rounded-xl border border-border-subtle bg-screen p-3 active:opacity-70"
    >
      <View className="min-w-0 flex-1 gap-1">
        <Text className="font-t3-medium text-sm text-foreground" numberOfLines={2}>
          {isNew
            ? gt`New skill suggested: ${{ name }}`
            : gt`Change suggested to the skill ${{ name }}`}
        </Text>
        <Text className="text-sm text-foreground-muted">
          {count === 1 ? (
            <T>Waits for you</T>
          ) : (
            gt`${plural(
              { count },
              {
                one: part`${{ count }} skill suggestion waits for you`,
                other: part`${{ count }} skill suggestions wait for you`,
              },
            )}`
          )}
        </Text>
      </View>
      <SymbolView name="chevron.right" size={14} tintColorClassName="accent-icon-muted" />
    </Pressable>
  );
}
