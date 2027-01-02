import type { DelegateChoice } from "@t3tools/client-runtime/moorage-delegation-text";
import { Text, View } from "nitro-ui-renderer";

import { middleEllipsis } from "../ui/middleEllipsis.ts";
import { useTheme } from "../ui/theme.ts";
import { usageLevelColor } from "./accountUsage.tsx";

/** About what a phone's row has room for; the end of a name tells similar accounts apart. */
export const ACCOUNT_MAX_CHARS = 32;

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
        {[middleEllipsis(choice.account, ACCOUNT_MAX_CHARS), choice.note]
          .filter(Boolean)
          .join(" · ")}
      </Text>
    </View>
  );
}
