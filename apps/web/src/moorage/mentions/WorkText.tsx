import { useAtomValue } from "@effect/atom-react";
import { findWorkMentions } from "@t3tools/client-runtime/moorage-work-mentions";
import type { MoorageWorkSummary } from "@t3tools/contracts/moorageWork";
import * as Atom from "effect/reactivity/Atom";
import { createContext, use, type ReactNode } from "react";

import type { WorkRowView } from "../products/model";
import { useProducts, workItemsAtom } from "../products/store";
import { mayNameTask, namedWork } from "./namedWork";
import { WorkItemChip } from "./WorkItemChip";

interface Reading {
  /** The item whose text it is: its own name leads nowhere new. */
  readonly number: number;
  readonly onOpen: (row: WorkRowView) => void;
}

const ReadingContext = createContext<Reading | null>(null);

/** Shows the items named in every WorkText inside it as chips. */
export function WorkTextOf({
  number,
  onOpen,
  children,
}: Reading & { readonly children: ReactNode }) {
  return <ReadingContext value={{ number, onOpen }}>{children}</ReadingContext>;
}

const NO_ITEMS = Atom.make((): ReadonlyArray<MoorageWorkSummary> => []);

/** An item's plain text, with the other items it names as chips. */
export function WorkText({ children: text }: { readonly children: string }) {
  const reading = use(ReadingContext);
  const mentions = reading
    ? findWorkMentions(text).filter(({ number }) => number !== reading.number)
    : [];
  const products = useProducts();
  const items = useAtomValue(mentions.some(mayNameTask) ? workItemsAtom : NO_ITEMS);
  if (reading === null || mentions.length === 0) return text;
  const parts: ReactNode[] = [];
  let start = 0;
  for (const mention of mentions) {
    const { index, written } = mention;
    const item = namedWork(products, items, mention);
    if (item === null) continue;
    parts.push(
      text.slice(start, index),
      <WorkItemChip
        key={index}
        item={item}
        onOpen={() => reading.onOpen(item.opens)}
        copy={written}
        written={written}
      />,
    );
    start = index + written.length;
  }
  return [...parts, text.slice(start)];
}
