import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import {
  ASK_AGAIN_FOR_MS,
  type AskedTwice,
  isLineOpen,
  type LineTone,
  type PageLine,
  partsBelow,
  pressTwice,
  titleOfLine,
  toggleLine,
} from "@t3tools/client-runtime/state/moorage-lines";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, Var, useGT } from "gt-react-native";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, type TextInputInstance, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { SearchField } from "../../components/ui/SearchField";
import { cn } from "../../lib/cn";
import { threadTitlesAtom } from "../../state/builds";

const DOT: Record<LineTone, string> = {
  busy: "bg-primary",
  waiting: "border-2 border-warning-foreground",
  good: "bg-emerald-500",
  bad: "bg-danger-foreground",
  warning: "bg-warning-foreground",
  quiet: "bg-foreground-muted opacity-40",
};
const ALARM: Partial<Record<LineTone, string>> = {
  bad: "text-danger-foreground",
  warning: "text-warning-foreground",
};

/** Seconds, ticking only while a time is shown that goes on. */
export function useNowSeconds(isTicking: boolean, everyMs = 1_000) {
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer moves the shown times on
  useEffect(() => {
    if (!isTicking) return;
    const id = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(id);
  }, [isTicking, everyMs]);
  return now / 1000;
}

export function useOpenLines() {
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  return {
    isOpen: (line: PageLine) => isLineOpen(open, line),
    toggle: (line: PageLine) => setOpen((current) => toggleLine(current, line)),
  };
}

export const useThreadTitles = (environmentId: EnvironmentId, lines: ReadonlyArray<PageLine>) =>
  useAtomValue(threadTitlesAtom(environmentId, lines));

export function LineSearch(props: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  const gt = useGT();
  const input = useRef<TextInputInstance | null>(null);
  return (
    <View className="flex-row">
      <SearchField
        inputRef={input}
        autoFocus={false}
        accessibilityLabel={props.label}
        clearAccessibilityLabel={gt`Clear search`}
        placeholder={props.label}
        value={props.value}
        onChangeText={props.onChange}
      />
    </View>
  );
}

/** Asks once in its place, for this very command. */
export function AskTwiceButton(props: {
  readonly line: string;
  readonly label: string;
  readonly question: string;
  readonly name: string;
  readonly disabled: boolean;
  readonly onDo: () => void;
}) {
  const { line, question, label } = props;
  const [asked, setAsked] = useState<AskedTwice | null>(null);
  const isAsking = asked?.key === line;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer takes the question back when nobody answers it
  useEffect(() => {
    if (asked === null) return;
    const id = setTimeout(() => setAsked(null), ASK_AGAIN_FOR_MS);
    return () => clearTimeout(id);
  }, [asked]);
  const handlePress = () => {
    const now = Date.now();
    const answer = pressTwice(asked, line, now);
    if (answer === "ask") setAsked({ key: line, at: now });
    if (answer !== "do") return;
    setAsked(null);
    props.onDo();
  };
  const text = isAsking ? question : label;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${text} ${props.name}`}
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      hitSlop={{ top: 4, bottom: 12, left: 16, right: 12 }}
      className={cn("rounded-full px-1.5 active:opacity-70", isAsking && "bg-danger")}
      onPress={handlePress}
    >
      <Text
        className={cn(
          "text-xs font-t3-medium",
          isAsking ? "text-danger-foreground" : "text-primary-text",
          props.disabled && "opacity-50",
        )}
      >
        {text}
      </Text>
    </Pressable>
  );
}

function LineRow(props: {
  readonly environmentId: EnvironmentId;
  readonly line: PageLine;
  readonly title: string;
  readonly isOpen: boolean;
  readonly onToggle: () => void;
  readonly action?: ReactNode;
  readonly more?: ReactNode;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environmentId, isOpen, line, title } = props;
  const { thread } = line;
  const alarm = ALARM[line.tone];
  const lines = isOpen ? undefined : 1;
  const name = (
    <Text
      className={cn(
        "text-sm font-t3-medium",
        thread === null ? "text-foreground" : "text-primary-text",
      )}
      numberOfLines={lines}
    >
      {title}
      {line.tag === null ? null : (
        <Text className="text-sm text-foreground-muted"> {line.tag}</Text>
      )}
    </Text>
  );
  return (
    <View className="gap-2 px-3 py-2.5">
      <View className="flex-row items-start gap-2">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Details of ${{ name: title }}`}
          accessibilityState={{ expanded: isOpen }}
          hitSlop={12}
          className="h-5 items-center justify-center active:opacity-70"
          onPress={props.onToggle}
        >
          <SymbolView
            name={isOpen ? "chevron.down" : "chevron.right"}
            size={12}
            tintColorClassName="accent-foreground-muted"
          />
        </Pressable>
        <View
          className="h-5 flex-row items-center gap-1.5"
          accessible={line.status !== ""}
          accessibilityLabel={line.place === null ? line.status : `${line.place}, ${line.status}`}
        >
          {line.place === null ? null : (
            <Text className="text-xs tabular-nums text-foreground-muted">{line.place}</Text>
          )}
          <View className={cn("size-2 rounded-full", DOT[line.tone])} />
        </View>
        <View className="min-w-0 flex-1 gap-0.5">
          <View className="flex-row items-baseline gap-2">
            <View className="min-w-0 flex-1">
              {thread === null ? (
                name
              ) : (
                <Pressable
                  accessibilityRole="link"
                  className="active:opacity-70"
                  onPress={() =>
                    navigation.dispatch(
                      StackActions.push("Thread", { environmentId, threadId: thread }),
                    )
                  }
                >
                  {name}
                </Pressable>
              )}
            </View>
            <Text
              className={cn(
                "text-xs tabular-nums",
                (line.alarm === "amount" ? alarm : undefined) ?? "text-foreground",
              )}
            >
              {line.corner}
            </Text>
          </View>
          <View className="flex-row items-center gap-2">
            <Text
              className="min-w-0 flex-1 text-xs tabular-nums text-foreground-muted"
              numberOfLines={lines}
            >
              {partsBelow(line).map((part, index) => (
                <Text
                  key={part}
                  className={cn(
                    "text-xs",
                    (line.alarm === "fact" && part === line.fact ? alarm : undefined) ??
                      "text-foreground-muted",
                  )}
                >
                  {index === 0 ? part : ` · ${part}`}
                </Text>
              ))}
            </Text>
            {props.action}
          </View>
        </View>
      </View>
      {isOpen ? (
        <View className="gap-1.5 pl-5">
          {line.command === null ? null : (
            <Text className="font-mono text-xs text-foreground" selectable>
              {line.command}
            </Text>
          )}
          {line.details.map((detail) => (
            <Text key={detail} className="text-xs text-foreground-muted">
              {detail}
            </Text>
          ))}
          {line.runs.map(({ id, text }) => (
            <Text key={id} className="text-xs tabular-nums text-foreground-muted">
              {text}
            </Text>
          ))}
          {props.more}
        </View>
      ) : null}
    </View>
  );
}

/** Two short lines for each entry, and the rest once it is open. */
export function LineRows(props: {
  readonly environmentId: EnvironmentId;
  readonly lines: ReadonlyArray<PageLine>;
  readonly titles: ReadonlyMap<string, string>;
  readonly open: ReturnType<typeof useOpenLines>;
  readonly renderAction?: (line: PageLine, title: string) => ReactNode;
  readonly renderMore?: (line: PageLine, title: string) => ReactNode;
}) {
  const { open, titles } = props;
  return props.lines.map((line) => {
    const title = titleOfLine(line, titles);
    const isOpen = open.isOpen(line);
    return (
      <LineRow
        key={line.key}
        environmentId={props.environmentId}
        line={line}
        title={title}
        isOpen={isOpen}
        onToggle={() => open.toggle(line)}
        action={props.renderAction?.(line, title)}
        more={isOpen ? props.renderMore?.(line, title) : null}
      />
    );
  });
}

export function NoMatches({ query }: { readonly query: string }) {
  return (
    <Text className="px-4 py-3 text-sm text-foreground-muted">
      <T>
        Nothing matches “<Var>{query}</Var>”.
      </T>
    </Text>
  );
}

export function ShowMore(props: { readonly count: number; readonly onShow: () => void }) {
  const gt = useGT();
  return props.count <= 0 ? null : (
    <ListActionRow label={gt`Show ${{ count: props.count }} more`} onPress={props.onShow} />
  );
}
