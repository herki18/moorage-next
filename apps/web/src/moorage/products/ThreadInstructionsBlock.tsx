/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  MoorageThreadInstruction,
  MoorageThreadInstructions,
} from "@t3tools/contracts/moorageInstructions";
import { Link } from "@tanstack/react-router";
import { ChevronRightIcon, ScrollTextIcon } from "lucide-react";
import { useState } from "react";

import { ThreadDetailsControl } from "~/components/chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "~/components/chat/ThreadDetailsSection";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
} from "~/components/chat/threadDetailsPanelStyles";
import { Alert, AlertTitle } from "~/components/ui/alert";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { useEnvironmentQuery } from "~/state/query";
import { ArtifactAge } from "../artifacts/ArtifactAge";
import { InstructionsText } from "./InstructionsText";
import { instructionsEnvironment, useAnswersInstructions } from "./instructions";
import { useProductsState } from "./store";

const keyOf = ({ kind, slug }: MoorageThreadInstruction) => `${kind}:${slug}`;
/** What the agent reads of it. A version of its own can say the same. */
const wordsOf = ({ name, repository, version, text }: MoorageThreadInstruction) =>
  JSON.stringify([name, repository, version > 0, text]);

/** What the next message brings that the thread does not have. */
function comingOf({ received, next }: MoorageThreadInstructions) {
  const has = new Map(received.map((entry) => [keyOf(entry), wordsOf(entry)]));
  return (next ?? []).filter((entry) => has.get(keyOf(entry)) !== wordsOf(entry));
}

function Entry({ entry }: { readonly entry: MoorageThreadInstruction }) {
  const { products } = useProductsState();
  const product = products.find(({ slug, projects }) =>
    entry.kind === "product"
      ? slug === entry.slug
      : projects.some((project) => project.slug === entry.slug),
  );
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="flex min-w-0 items-baseline gap-2 text-sm">
        <span className="truncate font-medium" dir="auto">
          {entry.name}
        </span>
        <span className="shrink-0 text-xs text-muted-foreground">
          {entry.kind === "product" ? "Product" : "Project"}
          {entry.version > 0 ? `, version ${entry.version}` : ""}
        </span>
        {product === undefined ? null : (
          <Link
            to="/settings/products"
            search={{
              product: product.slug,
              productProject: entry.kind === "project" ? entry.slug : undefined,
            }}
            hash={`${entry.kind}-instructions`}
            className="ml-auto shrink-0 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
          >
            Change
          </Link>
        )}
      </h3>
      {entry.version > 0 ? (
        <InstructionsText text={entry.text} className="max-h-80" />
      ) : (
        <p className="text-sm text-muted-foreground">
          These have ended, and the thread is told to stop following them.
        </p>
      )}
    </section>
  );
}

function InstructionsDialog({
  thread,
  open,
  onOpenChange,
}: {
  readonly thread: MoorageThreadInstructions;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const { received, at, kept, forked, unreadable, copy } = thread;
  const coming = comingOf(thread);
  const nothing = received.length === 0 && coming.length === 0;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Instructions</DialogTitle>
          <DialogDescription>
            {received.length > 0 && at !== null ? (
              <>
                {forked
                  ? "What the thread this one was forked from was told"
                  : "What this thread's agent was told"}{" "}
                <ArtifactAge at={new Date(at).toISOString()} full />, word for word. Your own
                messages come first, then the project's instructions, then the product's.
              </>
            ) : unreadable ? (
              "The instructions kept on this server could not be read. Its log says why."
            ) : nothing && copy !== undefined ? (
              `${copy.from} has no instructions for this repository.`
            ) : kept ? (
              "This thread's agent has not been told these yet."
            ) : (
              "No copy here. This computer gets instructions from the server that keeps your products, once that server is linked to it with full access."
            )}
            {copy === undefined ? null : (
              <>
                {" "}
                {nothing ? "Confirmed" : `They come from ${copy.from}, confirmed`}{" "}
                <ArtifactAge at={new Date(copy.confirmedAt).toISOString()} full />.
              </>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-5">
            {coming.length === 0 ? null : (
              <div className="flex flex-col gap-3">
                <Alert variant="info" size="compact">
                  <AlertTitle>
                    {received.length > 0
                      ? "They changed since. Your next message brings these:"
                      : "Your next message brings these:"}
                  </AlertTitle>
                </Alert>
                {coming.map((entry) => (
                  <Entry key={keyOf(entry)} entry={entry} />
                ))}
              </div>
            )}
            {received.length === 0 ? null : (
              <div className="flex flex-col gap-3">
                {coming.length === 0 ? null : (
                  <p className="text-sm text-muted-foreground">What it works with until then:</p>
                )}
                {received.map((entry) => (
                  <Entry key={keyOf(entry)} entry={entry} />
                ))}
              </div>
            )}
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

/** Which instructions the thread's agent got, as a row of T3 Code's details card. */
export function ThreadInstructionsBlock({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const { environmentId, threadId } = threadRef;
  const [open, setOpen] = useState(false);
  const { home, products } = useProductsState();
  const answers = useAnswersInstructions(environmentId) === true;
  const { data } = useEnvironmentQuery(
    answers ? instructionsEnvironment.ofThread({ environmentId, input: { threadId } }) : null,
  );
  if (data === null) return null;
  const { received, kept, unreadable, copy } = data;
  const coming = comingOf(data);
  const nothing = received.length === 0 && coming.length === 0;
  const elsewhere = nothing && (!kept || unreadable === true);
  // Nothing to say where nobody uses Products, or where nothing is written. A copy says how old it
  // is all the same: nothing written may only mean that it is behind.
  if (elsewhere ? home.server === null || products.length === 0 : nothing && copy === undefined)
    return null;
  const names = received.filter(({ version }) => version > 0).map(({ name }) => name);
  return (
    <ThreadDetailsSection
      headingId="thread-details-instructions-heading"
      title="Instructions"
      showHeading={false}
    >
      <ThreadDetailsControl variant="ghost" size="sm" onClick={() => setOpen(true)}>
        <ScrollTextIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
        <span className="shrink-0">Instructions</span>
        <span className="min-w-0 flex-1 truncate text-right text-xs font-normal text-muted-foreground">
          {elsewhere
            ? unreadable
              ? "Could not be read"
              : "None on this server"
            : nothing
              ? "None for this repository"
              : coming.length === 0
                ? names.join(", ") || "Ended"
                : received.length === 0
                  ? "With your next message"
                  : "Changed since"}
        </span>
        <ChevronRightIcon aria-hidden className={THREAD_DETAILS_PANEL_CHEVRON_CLASS} />
      </ThreadDetailsControl>
      <InstructionsDialog thread={data} open={open} onOpenChange={setOpen} />
    </ThreadDetailsSection>
  );
}
