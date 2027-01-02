import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { usesWorkOf } from "@t3tools/client-runtime/moorage-products";
import { workStateLabel } from "@t3tools/client-runtime/moorage-work";
import {
  workMentionsIn,
  type WrittenWorkMention,
} from "@t3tools/client-runtime/moorage-work-mentions";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MoorageWorkSummary } from "@t3tools/contracts/moorageWork";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useMemo } from "react";

import { useScreenReaderEnabled } from "../lib/appState";
import type { SelectableMarkdownWorkItem } from "../native/SelectableMarkdownText.types";
import { serverEnvironment } from "../state/server";
import { workEnvironment, workHomeAtom } from "./products";
import { STATE_COLOR } from "./work";

const KIND_ICON = {
  bug: "bug",
  story: "book-open",
  feature: "blocks",
  epic: "layers",
  task: "square-check",
} as const satisfies Record<MoorageWorkSummary["kind"], SelectableMarkdownWorkItem["icon"]>;

const colorOf = ({ kind, state }: MoorageWorkSummary) =>
  // A Task waits for nobody: to do, dropped or merged, it is grey, as on web.
  state === "to_do" || state === "dropped" || (kind === "task" && state === "landed")
    ? STATE_COLOR.rejected
    : STATE_COLOR[state];

interface Named {
  readonly source: string;
  readonly before: string;
  readonly icon: SelectableMarkdownWorkItem["icon"];
  readonly color: string;
  readonly status: string;
  readonly title: string;
  /** What the pill opens: a Task's own Story or Bug. */
  readonly opens: { readonly slug: string; readonly number: number };
}

const NONE: ReadonlyArray<Named> = [];
const noneAtom = Atom.make(NONE);

const byNumberCache = new WeakMap<object, ReadonlyMap<number, MoorageWorkSummary>>();

const namedAtom = Atom.family((key: string) => {
  const [environmentId, mentions] = JSON.parse(key) as [
    EnvironmentId,
    ReadonlyArray<WrittenWorkMention>,
  ];
  return Atom.make((get): ReadonlyArray<Named> => {
    const home = get(workHomeAtom);
    if (
      home === null ||
      !usesWorkOf(home, environmentId, get(serverEnvironment.configValueAtom(environmentId)))
    )
      return NONE;
    const list = Option.getOrNull(
      AsyncResult.value(get(workEnvironment.list({ environmentId: home, input: {} }))),
    );
    if (list === null) return NONE;
    let byNumber = byNumberCache.get(list);
    if (byNumber === undefined)
      byNumberCache.set(list, (byNumber = new Map(list.items.map((item) => [item.number, item]))));
    const named = mentions.flatMap((mention): Named[] => {
      const item = byNumber.get(mention.number);
      if (item === undefined || item.archived) return [];
      if (mention.kind !== null && mention.kind !== item.kind) return [];
      const opened = item.kind === "task" ? byNumber.get(item.parent ?? -1) : item;
      if (opened === undefined || opened.archived) return [];
      return [
        {
          source: mention.written,
          before: mention.before,
          icon: KIND_ICON[item.kind],
          color: colorOf(item),
          status: workStateLabel(item.state),
          title: item.title,
          opens: { slug: opened.project, number: opened.number },
        },
      ];
    });
    const before = Option.getOrUndefined(get.self<ReadonlyArray<Named>>());
    // A change to some other item reads the list again; this message's pills stay as they are.
    return before?.length === named.length &&
      before.every(
        (entry, index) =>
          entry.source === named[index]!.source &&
          entry.before === named[index]!.before &&
          entry.color === named[index]!.color &&
          entry.status === named[index]!.status &&
          entry.title === named[index]!.title &&
          entry.opens.number === named[index]!.opens.number &&
          entry.opens.slug === named[index]!.opens.slug,
      )
      ? before
      : named;
  }).pipe(Atom.withLabel("mobile:work-mentions"));
});

/**
 * The Work Items a message names, of the server its thread's agents use, as pills. While a reply streams
 * in, a name that ends the text is left as text: "Bug 2" may still become "Bug 23".
 */
export function useWorkMentions(
  environmentId: EnvironmentId | undefined,
  markdown: string,
  streaming: boolean,
  /** The item the text belongs to: its own name leads nowhere new. */
  own?: number,
): ReadonlyArray<SelectableMarkdownWorkItem> | undefined {
  const text = markdown.trimEnd();
  const mentions = workMentionsIn(text).filter(
    ({ written, number }) => number !== own && (!streaming || !text.endsWith(written)),
  );
  const named = useAtomValue(
    environmentId && mentions.length
      ? namedAtom(JSON.stringify([environmentId, mentions]))
      : noneAtom,
  );
  const navigation = useNavigation();
  const screenReader = useScreenReaderEnabled();
  return useMemo(
    () =>
      named.length === 0
        ? undefined
        : named.map(({ opens, ...item }) => ({
            ...item,
            // As written, so the pill reads as the sentence does. A screen reader reads the label,
            // and can't see the color that tells the status.
            label: screenReader ? `${item.source}, ${item.status}` : item.source,
            open: () => navigation.dispatch(StackActions.push("WorkItem", opens)),
          })),
    [named, navigation, screenReader],
  );
}
