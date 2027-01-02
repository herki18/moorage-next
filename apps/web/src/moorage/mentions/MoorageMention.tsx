import { useAtomValue } from "@effect/atom-react";
import { usesWorkOf } from "@t3tools/client-runtime/moorage-products";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { MoorageWorkSummary } from "@t3tools/contracts/moorageWork";
import * as Atom from "effect/reactivity/Atom";
import type { ReactElement, ReactNode } from "react";

import { hastPlainTextDeep } from "~/components/chat/markdownHast.logic";
import { ContextChip, ContextChipLabel } from "~/components/ContextChip";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { serverEnvironment } from "~/state/server";
import { useNamedArtifact } from "../artifacts/data";
import { lookOf, type Artifact } from "../artifacts/kinds";
import { serverInAddress } from "../artifacts/server";
import { openThreadArtifact } from "../artifacts/thread/openArtifact";
import { openWorkItemBeside } from "../panel/openWorkItem";
import { itemOfNumber } from "../panel/workItem";
import { findWorkScope, type ProductEntry } from "../products/data";
import { productsAtom, workItemsAtom, workServerAtom } from "../products/store";
import { readAddress, type AddressMention } from "./address";
import { mayNameTask, namedRow, namedWork, type NamedWork } from "./namedWork";
import { WorkItemChip } from "./WorkItemChip";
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

/** The item a mention means, when it is one the thread's server has. */
function workOf(
  products: ReadonlyArray<ProductEntry>,
  items: ReadonlyArray<MoorageWorkSummary>,
  mention: Mention,
): NamedWork | null {
  if (mention.type === "work") return namedWork(products, items, mention.work);
  if (mention.type !== "address" || findWorkScope(products, mention.slug) === undefined)
    return null;
  const row = itemOfNumber(products, mention.item);
  return row === undefined ? null : namedRow(row);
}

/** Whether a link's text after the item's name is that item's own title. */
function namesTitled(
  products: ReadonlyArray<ProductEntry>,
  items: ReadonlyArray<MoorageWorkSummary>,
  work: WorkMention & { readonly title: string },
) {
  const title = namedWork(products, items, work)?.title;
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
const NO_WORK = Atom.make(false);
/** Whether a number in a thread of this server is one of the items the app shows. */
const namesWorkAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    usesWorkOf(
      get(workServerAtom),
      environmentId,
      get(serverEnvironment.configValueAtom(environmentId)),
    ),
  ),
);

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
  const namesWork = useAtomValue(
    threadRef !== undefined && (ofWork || named !== null)
      ? namesWorkAtom(threadRef.environmentId)
      : NO_WORK,
  );
  const mention =
    // A number still streaming in ("Bug 2" before "Bug 23") would show another item.
    (markdown.isStreaming && read?.type !== "titled") || (ofWork && !namesWork) ? null : read;
  const titledWork = !markdown.isStreaming && namesWork ? named : null;
  const products = useAtomValue(
    mention === null || (mention.type === "titled" && titledWork === null)
      ? NO_PRODUCTS
      : productsAtom,
  );
  const work = mention?.type === "work" ? mention.work : titledWork;
  const items = useAtomValue(work !== null && mayNameTask(work) ? workItemsAtom : NO_ITEMS);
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
  const item = workOf(products, items, shown);
  return item === null ? (
    asText
  ) : (
    <WorkItemChip
      item={item}
      onOpen={() => openWorkItemBeside(threadRef, item.opens)}
      copy={copy}
      titled={titled}
      written={grouped}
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
