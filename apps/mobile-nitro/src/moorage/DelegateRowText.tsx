import type { DelegateChoice } from "@t3tools/client-runtime/moorage-delegation-text";
import { Text, View } from "nitro-ui-renderer";

import { useTheme } from "../ui/theme.ts";
import { usageLevelColor } from "./accountUsage.tsx";

/** Who would do the work and what's left there; the account goes below, where it has room. */
export function DelegateRowText({ choice }: { readonly choice: DelegateChoice }) {
  const theme = useTheme();
  return (
    <View layout={{ flex: 1, minWidth: 0 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text
          fontSize={16}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="core-text"
          layout={{ flex: 1, minWidth: 0 }}
        >
          {choice.label}
        </Text>
        {choice.room ? (
          <Text
            fontSize={12}
            color={usageLevelColor(choice.room.level, theme, theme.muted)}
            numberOfLines={1}
            iosRenderer="core-text"
            layout={{ flexShrink: 0 }}
          >
            {choice.room.text}
          </Text>
        ) : null}
      </View>
      <Text
        fontSize={13}
        color={theme.muted}
        numberOfLines={1}
        iosRenderer="core-text"
        ellipsizeMode="tail"
      >
        {choice.description}
      </Text>
    </View>
  );
}
