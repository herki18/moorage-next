import { part, plural, useGT } from "gt-react-native";
import { View } from "react-native";

import { Button } from "../components/ui/Button";

/** The page scrolls as one, so it draws a skill's many files and long texts a part at a time. */
export const FILES_AT_ONCE = 40;

export function ShowMoreFiles({
  left,
  onPress,
}: {
  readonly left: number;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  return left <= 0 ? null : (
    <View className="items-center py-2">
      <Button
        size="compact"
        tone="text"
        label={gt`${plural(
          { count: left },
          {
            one: part`Show ${{ count: left }} more file`,
            other: part`Show ${{ count: left }} more files`,
          },
        )}`}
        onPress={onPress}
      />
    </View>
  );
}

export function ShowMoreLines({
  left,
  onPress,
}: {
  readonly left: number;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  return left <= 0 ? null : (
    <View className="items-center border-t border-border-subtle py-2">
      <Button
        size="compact"
        tone="text"
        label={gt`${plural(
          { count: left },
          {
            one: part`Show ${{ count: left }} more line`,
            other: part`Show ${{ count: left }} more lines`,
          },
        )}`}
        onPress={onPress}
      />
    </View>
  );
}
