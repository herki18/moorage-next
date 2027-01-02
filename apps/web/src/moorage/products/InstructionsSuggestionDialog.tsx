/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { WaitingInstructions } from "@t3tools/client-runtime/moorage-products";

import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { InstructionsSuggestions } from "./InstructionsSuggestions";
import { useInstructions } from "./instructions";

/** One suggestion, for a person to decide on in the thread that made it. */
export function InstructionsSuggestionDialog({
  owner,
  id,
  onClose,
}: {
  readonly owner: WaitingInstructions;
  readonly id: number;
  readonly onClose: () => void;
}) {
  const { kind, slug, name } = owner;
  const { data, error, refresh } = useInstructions({ kind, slug });
  const suggestions = data?.suggestions.filter((suggestion) => suggestion.id === id) ?? [];
  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogPopup className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>Instructions for {name}</DialogTitle>
          <DialogDescription>
            {kind === "product"
              ? "Agents get them in every thread of this Product's Projects."
              : "Agents get them in every thread of this Project."}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {data !== null && suggestions.length > 0 ? (
            <InstructionsSuggestions
              current={data}
              suggestions={suggestions}
              inItsThread
              onDecided={onClose}
              onRefused={refresh}
            />
          ) : (
            <p role="status" className="py-6 text-center text-sm text-muted-foreground">
              {data === null
                ? (error ?? "Reading it…")
                : "It was approved, rejected or replaced meanwhile."}
            </p>
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
