import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { MoorageWorkSummary } from "@t3tools/contracts/moorageWork";
import * as Atom from "effect/reactivity/Atom";
import type { ReactElement, ReactNode } from "react";

import { hastPlainTextDeep } from "~/components/chat/markdownHast.logic";
import { ContextChip, ContextChipLabel } from "~/components/ContextChip";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useNamedArtifact } from "../artifacts/data";
import { lookOf, type Artifact } from "../artifacts/kinds";
import { serverInAddress } from "../artifacts/server";
import { openThreadArtifact } from "../artifacts/thread/openArtifact";
import { openWorkItemBeside } from "../panel/MoorageSurfaceContent";
import { KIND_LABEL, itemName, itemOfNumber } from "../panel/workItem";
import { findWorkScope, type ProductEntry } from "../products/data";
import { productsAtom, workItemsAtom, workServerAtom } from "../products/store";
import { KIND_ICON, STATUS_LOOK, itemStatus, taskStatus, type ItemStatus } from "../shared/look";
import { readAddress, type AddressMention } from "./address";
import {
  isTitleOf,
  workMentionInLabel,
  workMentionWithTitle,
  type WorkMention,
} from "./workMention";

type Mention =
  | { readonly type: "work"; readonly work: WorkMention }
  | AddressMention
  /** A link that leads nowhere, named after one of the thread's own artifacts. */
  | { readonly type: "titled"; readonly title: string };

// What agents write when they have no address: `()`, `(#233)`, `(moorage#233)`, or a scheme
// the chat drops.
const leadsNowhere = (href: string | undefined) => !href || /^[\w-]*#\d+$/.test(href);

function readMention(href: string | undefined, node: unknown, mark: unknown): Mention | null {
  if (leadsNowhere(href)) {
    const label = (typeof mark === "string" && mark) || hastPlainTextDeep(node).trim();
    const work = workMentionInLabel(label);
    if (work) return { type: "work", work };
    return label === "" ? null : { type: "titled", title: label };
  }
  return href === undefined ? null : readAddress(href, window.location);
}

function workRow(products: ReadonlyArray<ProductEntry>, mention: Mention) {
  if (mention.type === "artifact" || mention.type === "titled") return null;
  if (mention.type === "address" && findWorkScope(products, mention.slug) === undefined)
    return null;
  const row = itemOfNumber(products, mention.type === "work" ? mention.work.number : mention.item);
  if (row === undefined) return null;
  return mention.type === "work" && mention.work.kind !== null && mention.work.kind !== row.kind
    ? null
    : row;
}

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

/** A Task has no row: it shows in its Story or Bug, which its chip opens. */
function taskOf(
  items: ReadonlyArray<MoorageWorkSummary>,
  products: ReadonlyArray<ProductEntry>,
  mention: Mention,
) {
  if (mention.type !== "work" || (mention.work.kind ?? "task") !== "task") return null;
  const task = summaryOf(items, mention.work.number);
  if (task?.kind !== "task" || task.archived || task.parent === null) return null;
  const parent = itemOfNumber(products, task.parent);
  return parent === undefined ? null : { task, parent };
}

/** Whether a link's text after the item's name is that item's own title. */
function namesTitled(
  products: ReadonlyArray<ProductEntry>,
  items: ReadonlyArray<MoorageWorkSummary>,
  work: WorkMention & { readonly title: string },
) {
  const mention = { type: "work", work } as const;
  const title = workRow(products, mention)?.title ?? taskOf(items, products, mention)?.task.title;
  return title !== undefined && isTitleOf(work.title, title);
}

/** An artifact address names the server that keeps it; the thread opens only its own server's. */
const artifactHere = (
  products: ReadonlyArray<ProductEntry>,
  mention: Mention | null,
  threadRef: ScopedThreadRef | undefined,
) =>
  mention?.type === "artifact" &&
  threadRef !== undefined &&
  findWorkScope(products, mention.slug) !== undefined &&
  (mention.env === undefined
    ? serverInAddress(threadRef.environmentId) === undefined
    : mention.env === threadRef.environmentId)
    ? mention.number
    : null;

const NO_PRODUCTS = Atom.make((): ReadonlyArray<ProductEntry> => []);
const NO_ITEMS = Atom.make((): ReadonlyArray<MoorageWorkSummary> => []);
const NO_SERVER = Atom.make((): EnvironmentId | null => null);

/**
 * A Work Item or artifact a conversation's message names, as its chip, which opens it beside the
 * thread. A link that leads nowhere and names nothing known shows as its text; null for any other
 * link, and for every link outside a conversation's messages.
 */
export function useMoorageMention(
  href: string | undefined,
  props: object,
  node: unknown,
  children: ReactNode,
  markdown: {
    readonly threadRef: ScopedThreadRef | undefined;
    readonly moorageMentions: boolean;
    readonly isStreaming: boolean;
  },
): ReactElement | null {
  const threadRef = markdown.moorageMentions ? markdown.threadRef : undefined;
  const mark = (props as Record<string, unknown>)["data-moorage-work"];
  const read = threadRef === undefined ? null : readMention(href, node, mark);
  // A written link may name an item and then its title: `[Bug 233, "Its title"]()`.
  const named = read?.type === "titled" ? workMentionWithTitle(read.title) : null;
  const ofWork = read?.type === "work" || read?.type === "address";
  const workServer = useAtomValue(ofWork || named !== null ? workServerAtom : NO_SERVER);
  const mention =
    // A number still streaming in ("Bug 2" before "Bug 23") would show another item.
    (markdown.isStreaming && read?.type !== "titled") ||
    // Work's numbers are its own server's: a thread on another server names other things.
    (ofWork && workServer !== threadRef?.environmentId)
      ? null
      : read;
  const titledWork =
    !markdown.isStreaming && workServer === threadRef?.environmentId ? named : null;
  const products = useAtomValue(
    mention === null || (mention.type === "titled" && titledWork === null)
      ? NO_PRODUCTS
      : productsAtom,
  );
  const work = mention?.type === "work" ? mention.work : titledWork;
  const items = useAtomValue(
    work !== null && (work.kind ?? "task") === "task" ? workItemsAtom : NO_ITEMS,
  );
  const shown: Mention | null =
    titledWork !== null && namesTitled(products, items, titledWork)
      ? { type: "work", work: titledWork }
      : mention;
  const wanted = shown?.type === "titled" ? shown.title : artifactHere(products, shown, threadRef);
  const artifact = useNamedArtifact(threadRef, wanted);
  const asText =
    mark !== undefined || read?.type === "work" || (read?.type === "titled" && !href) ? (
      <>{children}</>
    ) : null;
  if (shown === null || threadRef === undefined) return asText;
  const label = hastPlainTextDeep(node);
  const copy =
    shown.type === "work" || shown.type === "titled"
      ? label
      : `[${label || shown.href}](${shown.href})`;
  // One of a group ("Bugs 1", "2") reads as the sentence wrote it.
  const grouped = typeof mark === "string" && mark !== "" ? label : undefined;
  const titled = !grouped && label !== "" && workMentionInLabel(label) === null;
  if (wanted !== null)
    return artifact ? (
      <ArtifactChip artifact={artifact} threadRef={threadRef} copy={copy} />
    ) : (
      asText
    );
  const row = workRow(products, shown);
  if (row)
    return (
      <WorkItemChip
        item={{ ...row, name: itemName(row), status: itemStatus(row) }}
        onOpen={() => openWorkItemBeside(threadRef, row)}
        copy={copy}
        titled={titled}
        written={grouped}
      />
    );
  const found = taskOf(items, products, shown);
  if (found === null) return asText;
  const { task, parent } = found;
  return (
    <WorkItemChip
      item={{
        kind: "task",
        number: task.number,
        title: task.title,
        name: `${KIND_LABEL.task} ${task.number}`,
        status: taskStatus(task.state),
      }}
      onOpen={() => openWorkItemBeside(threadRef, parent)}
      copy={copy}
      titled={titled}
      written={grouped}
    />
  );
}

/**
 * Its kind's icon in its status's colour and its name, as the sentence names it ("Bug 233"), so it
 * reads as a word; its title only when the link's text went on to give it.
 */
function WorkItemChip({
  item,
  onOpen,
  copy,
  titled,
  written,
}: {
  readonly item: {
    readonly kind: keyof typeof KIND_ICON;
    readonly number: number;
    readonly title: string;
    readonly name: string;
    readonly status: ItemStatus;
  };
  readonly onOpen: () => void;
  readonly copy: string;
  readonly titled: boolean;
  /** Shown for the item's name. */
  readonly written: string | undefined;
}) {
  const Icon = KIND_ICON[item.kind];
  const { status } = item;
  return (
    <SharedTooltipTrigger
      label={`${item.name} · ${status.label} · ${item.title}`}
      render={
        <ContextChip
          className="bg-foreground/6 px-1 hover:bg-foreground/10"
          render={<button type="button" onClick={onOpen} />}
          aria-label={`${item.name}, ${status.label}: ${item.title}`}
          data-markdown-copy={copy}
        >
          <Icon aria-hidden className={STATUS_LOOK[status.key].text} />
          {/* Chat text may break anywhere, so the name has to refuse it. */}
          <span className="shrink-0 whitespace-nowrap tabular-nums">{written ?? item.name}</span>
          {titled ? (
            <ContextChipLabel className="max-w-56 font-normal opacity-70">
              {item.title}
            </ContextChipLabel>
          ) : null}
        </ContextChip>
      }
    />
  );
}

function ArtifactChip({
  artifact,
  threadRef,
  copy,
}: {
  readonly artifact: Pick<Artifact, "number" | "title" | "kind" | "file">;
  readonly threadRef: ScopedThreadRef;
  readonly copy: string;
}) {
  const { icon: Icon, label } = lookOf(artifact);
  return (
    <SharedTooltipTrigger
      label={`${label} · ${artifact.title}`}
      render={
        <ContextChip
          render={<button type="button" onClick={() => openThreadArtifact(threadRef, artifact)} />}
          aria-label={`${label}, ${artifact.title}`}
          data-markdown-copy={copy}
        >
          <Icon aria-hidden className="text-muted-foreground" />
          <ContextChipLabel>{artifact.title}</ContextChipLabel>
        </ContextChip>
      }
    />
  );
}
