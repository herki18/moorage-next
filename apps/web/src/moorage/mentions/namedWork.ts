import type { MoorageWorkSummary } from "@t3tools/contracts/moorageWork";

import { KIND_LABEL, itemName, itemOfNumber } from "../panel/workItem";
import type { ProductEntry } from "../products/data";
import type { WorkRowView } from "../products/model";
import { itemStatus, taskStatus, type ItemStatus } from "../shared/look";
import type { WorkMention } from "./workMention";

/** An item a text names, as its chip shows it, and what the chip opens. */
export interface NamedWork {
  readonly kind: keyof typeof KIND_LABEL;
  readonly name: string;
  readonly title: string;
  readonly status: ItemStatus;
  readonly opens: WorkRowView;
}

export const namedRow = (row: WorkRowView): NamedWork => ({
  kind: row.kind,
  name: itemName(row),
  title: row.title,
  status: itemStatus(row),
  opens: row,
});

const summariesByNumber = new WeakMap<
  ReadonlyArray<MoorageWorkSummary>,
  ReadonlyMap<number, MoorageWorkSummary>
>();

function summaryOf(items: ReadonlyArray<MoorageWorkSummary>, number: number) {
  let byNumber = summariesByNumber.get(items);
  if (byNumber === undefined)
    summariesByNumber.set(items, (byNumber = new Map(items.map((item) => [item.number, item]))));
  return byNumber.get(number);
}

/** Whether a name may be a Task's, which only the summaries hold. */
export const mayNameTask = ({ kind }: WorkMention) => (kind ?? "task") === "task";

/** The item a name means, or null when there is none of that kind and number. */
export function namedWork(
  products: ReadonlyArray<ProductEntry>,
  items: ReadonlyArray<MoorageWorkSummary>,
  mention: WorkMention,
): NamedWork | null {
  const row = itemOfNumber(products, mention.number);
  if (row !== undefined)
    return mention.kind === null || mention.kind === row.kind ? namedRow(row) : null;
  if (!mayNameTask(mention)) return null;
  // A Task has no row: it shows in its Story or Bug, which its chip opens.
  const task = summaryOf(items, mention.number);
  if (task?.kind !== "task" || task.archived || task.parent === null) return null;
  const opens = itemOfNumber(products, task.parent);
  return opens === undefined
    ? null
    : {
        kind: "task",
        name: `${KIND_LABEL.task} ${task.number}`,
        title: task.title,
        status: taskStatus(task.state),
        opens,
      };
}
