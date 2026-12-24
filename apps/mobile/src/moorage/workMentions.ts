import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { workMentionsIn } from "@t3tools/client-runtime/moorage-work-mentions";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MoorageWorkSummary } from "@t3tools/contracts/moorageWork";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useMemo } from "react";

import type { SelectableMarkdownWorkItem } from "../native/SelectableMarkdownText.types";
import { workEnvironment, workHomeAtom } from "./products";
import { STATE_COLOR } from "./work";

const KIND_ICON = {
  bug: "bug",
  story: "book-open",
  feature: "blocks",
  epic: "layers",
  task: "square-check",
} as const satisfies Record<MoorageWorkSummary["kind"], SelectableMarkdownWorkItem["icon"]>;

const colorOf = (state: MoorageWorkSummary["state"]) =>
  state === "to_do" || state === "dropped" ? STATE_COLOR.proposed : STATE_COLOR[state];

interface Named {
  readonly source: string;
  readonly label: string;
  readonly icon: SelectableMarkdownWorkItem["icon"];
  readonly color: string;
  /** What the pill opens: a Task's own Story or Bug. */
  readonly opens: { readonly slug: string; readonly number: number };
}

const NONE: ReadonlyArray<Named> = [];
const noneAtom = Atom.make(NONE);

const byNumberCache = new WeakMap<object, ReadonlyMap<number, MoorageWorkSummary>>();

const namedAtom = Atom.family((key: string) => {
  const [environmentId = "", ...written] = key.split("\n");
  return Atom.make((get): ReadonlyArray<Named> => {
    // Work's numbers are its own server's: a thread on another server names other things.
    const home = get(workHomeAtom);
    if (home === null || home !== environmentId) return NONE;
    const list = Option.getOrNull(
      AsyncResult.value(get(workEnvironment.list({ environmentId: home, input: {} }))),
    );
    if (list === null) return NONE;
    let byNumber = byNumberCache.get(list);
    if (byNumber === undefined)
      byNumberCache.set(list, (byNumber = new Map(list.items.map((item) => [item.number, item]))));
    const named = workMentionsIn(written.join("\n")).flatMap((mention): Named[] => {
      const item = byNumber.get(mention.number);
      if (item === undefined || item.archived) return [];
      if (mention.kind !== null && mention.kind !== item.kind) return [];
      const opened = item.kind === "task" ? byNumber.get(item.parent ?? -1) : item;
      if (opened === undefined) return [];
      return [
        {
          source: mention.written,
          // As written, so the pill reads as the sentence does.
          label: mention.written,
          icon: KIND_ICON[item.kind],
          color: colorOf(item.state),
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
          entry.color === named[index]!.color &&
          entry.opens.number === named[index]!.opens.number,
      )
      ? before
      : named;
  }).pipe(Atom.withLabel("mobile:work-mentions"));
});

/**
 * The Work Items a message names that exist on its thread's server, as pills. A name that ends the
 * text is left as text: while a reply streams in, "Bug 2" may still become "Bug 23".
 */
export function useWorkMentions(
  environmentId: EnvironmentId | undefined,
  markdown: string,
): ReadonlyArray<SelectableMarkdownWorkItem> | undefined {
  const written = workMentionsIn(markdown.trimEnd())
    .filter((mention) => !markdown.trimEnd().endsWith(mention.written))
    .map((mention) => mention.written)
    .sort();
  const named = useAtomValue(
    environmentId && written.length ? namedAtom([environmentId, ...written].join("\n")) : noneAtom,
  );
  const navigation = useNavigation();
  return useMemo(
    () =>
      named.length === 0
        ? undefined
        : named.map(({ opens, ...item }) => ({
            ...item,
            open: () => navigation.dispatch(StackActions.push("WorkItem", opens)),
          })),
    [named, navigation],
  );
}
