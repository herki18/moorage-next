import type { DelegateChoice } from "@t3tools/client-runtime/moorage-delegation-text";
import { Pressable, StyleSheet, View } from "react-native";

import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

const ROOM_TEXT = {
  ok: "text-foreground-muted",
  low: "text-warning-foreground",
  out: "text-danger-foreground",
} as const;

/** Who would do the work and what's left there; the account goes below, where it has room. */
export function DelegateRow(props: {
  readonly choice: DelegateChoice;
  readonly onPress: () => void;
  readonly isLast: boolean;
}) {
  const { choice } = props;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      className="flex-row items-center gap-2.5 border-border px-3.5 py-2 active:opacity-60"
      style={{ borderBottomWidth: props.isLast ? 0 : StyleSheet.hairlineWidth }}
    >
      <ProviderIcon iconUrl={choice.iconUrl} provider={choice.driver} size={16} />
      <View className="min-w-0 flex-1">
        <View className="flex-row items-baseline gap-2">
          <Text
            className="min-w-0 flex-1 font-t3-medium text-base text-foreground"
            numberOfLines={1}
          >
            {choice.label}
          </Text>
          {choice.room ? (
            <Text className={cn("shrink-0 text-xs tabular-nums", ROOM_TEXT[choice.room.level])}>
              {choice.room.text}
            </Text>
          ) : null}
        </View>
        <View className="flex-row">
          <Text
            className="shrink text-xs text-foreground-muted"
            numberOfLines={1}
            ellipsizeMode="middle"
          >
            {choice.account}
          </Text>
          {choice.note ? (
            // Gives way before the account, whose end tells similar names apart.
            <Text
              className="text-xs text-foreground-muted"
              style={{ flexShrink: 99999 }}
              numberOfLines={1}
            >
              {` · ${choice.note}`}
            </Text>
          ) : null}
        </View>
      </View>
    </Pressable>
  );
}
