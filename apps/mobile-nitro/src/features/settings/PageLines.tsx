import { useAtomValue } from "@effect/atom-react";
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
import { msg } from "gt-i18n";
import { useEffect, useState, type ReactNode } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import { threadTitlesAtom } from "../../state/builds.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { ActionRow, FieldRow, Note } from "./controls.tsx";

const dotColor = (theme: Theme, tone: LineTone) =>
  ({
    busy: theme.working,
    waiting: theme.warning,
    good: theme.online,
    bad: theme.danger,
    warning: theme.warning,
    quiet: theme.tertiary,
  })[tone];

/** Seconds, ticking only while a time is shown that goes on. */
export function useNowSeconds(isTicking: boolean, everyMs = 1_000) {
  const [now, setNow] = useState(() => Date.now());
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
  const m = useMessages();
  const theme = useTheme();
  const [clearedCount, setClearedCount] = useState(0);
  return (
    <GroupedSection>
      <View layout={{ flexDirection: "row", alignItems: "center" }}>
        <View layout={{ flex: 1 }}>
          <FieldRow
            key={clearedCount}
            verbatim
            defaultValue=""
            placeholder={props.label}
            onChange={props.onChange}
          />
        </View>
        {props.value === "" ? null : (
          <Pressable
            accessibilityTitle={m(msg("Clear search"))}
            onPress={() => {
              setClearedCount(clearedCount + 1);
              props.onChange("");
            }}
            layout={{ width: 48, height: 44, justifyContent: "center", alignItems: "center" }}
          >
            <Icon name="xmark" size={15} color={theme.muted} />
          </Pressable>
        )}
      </View>
    </GroupedSection>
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
  const theme = useTheme();
  const [asked, setAsked] = useState<AskedTwice | null>(null);
  const isAsking = asked?.key === line;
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
      disabled={props.disabled}
      accessibilityTitle={`${text} ${props.name}`}
      onPress={handlePress}
      layout={{
        minWidth: 56,
        minHeight: 44,
        paddingLeft: 10,
        paddingRight: 10,
        alignItems: "center",
        justifyContent: "center",
      }}
      style={{ cornerRadius: 22, ...(isAsking ? { background: theme.dangerBackground } : {}) }}
    >
      <Text
        fontSize={13}
        fontWeight="medium"
        color={props.disabled ? theme.tertiary : isAsking ? theme.danger : theme.primary}
        numberOfLines={1}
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
  const m = useMessages();
  const theme = useTheme();
  const { environmentId, isOpen, line, title } = props;
  const { thread } = line;
  const alarm = line.tone === "bad" ? theme.danger : theme.warning;
  const name = (
    <Text
      fontSize={15}
      fontWeight="medium"
      color={thread === null ? theme.foreground : theme.primary}
      numberOfLines={isOpen ? 0 : 1}
    >
      {line.tag === null ? title : `${title} · ${line.tag}`}
    </Text>
  );
  const details = [...line.details, ...line.runs.map(({ text }) => text)];
  return (
    <View layout={{ paddingRight: 12, paddingTop: 4, paddingBottom: 4 }}>
      <View layout={{ flexDirection: "row", alignItems: "center" }}>
        <Pressable
          // Neither the dot nor the arrow says anything there by itself.
          accessibilityTitle={[
            isOpen
              ? m(msg`Hide the details of ${{ name: title }}`)
              : m(msg`Show the details of ${{ name: title }}`),
            line.status,
          ]
            .filter(Boolean)
            .join(", ")}
          onPress={props.onToggle}
          layout={{
            flexDirection: "row",
            width: 48,
            minHeight: 48,
            gap: 6,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon name={isOpen ? "chevron.down" : "chevron.right"} size={12} color={theme.muted} />
          <View
            layout={{ width: 8, height: 8 }}
            style={{ cornerRadius: 4, background: dotColor(theme, line.tone) }}
          />
        </Pressable>
        <View layout={{ flex: 1, gap: 2 }}>
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <View layout={{ flex: 1 }}>
              {thread === null ? (
                name
              ) : (
                <Pressable
                  onPress={() => openAppLink({ kind: "thread", environmentId, threadId: thread })}
                >
                  {name}
                </Pressable>
              )}
            </View>
            <Text
              fontSize={13}
              color={line.alarm === "amount" ? alarm : theme.foreground}
              numberOfLines={1}
            >
              {line.corner}
            </Text>
          </View>
          <Text
            fontSize={12}
            color={line.alarm === "fact" ? alarm : theme.muted}
            numberOfLines={isOpen ? 0 : 1}
          >
            {[...(line.place === null ? [] : [`#${line.place}`]), ...partsBelow(line)].join(" · ")}
          </Text>
        </View>
        {props.action}
      </View>
      {isOpen ? (
        <View layout={{ gap: 6, paddingLeft: 48, paddingBottom: 8 }}>
          {line.command === null ? null : (
            <Text fontSize={13} color={theme.foreground} numberOfLines={0}>
              {line.command}
            </Text>
          )}
          {details.length === 0 ? null : (
            <Text fontSize={12} lineHeight={17} color={theme.muted} numberOfLines={0}>
              {details.join("\n")}
            </Text>
          )}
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
  const m = useMessages();
  return <Note>{m(msg`Nothing matches “${{ query }}”.`)}</Note>;
}

export function ShowMore(props: { readonly count: number; readonly onShow: () => void }) {
  const m = useMessages();
  return props.count <= 0 ? null : (
    <ActionRow
      icon="chevron.down"
      title={m(msg`Show ${{ count: props.count }} more`)}
      onPress={props.onShow}
    />
  );
}
