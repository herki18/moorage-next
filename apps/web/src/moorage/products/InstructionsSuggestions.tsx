/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type {
  MoorageInstructions,
  MoorageInstructionsSuggestion,
} from "@t3tools/contracts/moorageInstructions";
import { Link, useLocation } from "@tanstack/react-router";
import { useEffect, useState } from "react";

import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { ArtifactAge } from "../artifacts/ArtifactAge";
import { InstructionsDiff } from "./InstructionsDiff";
import { decideSuggestion, suggestionHash } from "./instructions";
import { useMayChangeProducts } from "./store";
import { hidesCharacters, visibleText } from "@t3tools/shared/moorageVisibleText";

const STILL_AFTER_MS = 1_000;

/** A notice that leads to a suggestion shows it from its first line, and not the text box below it. */
const showFromTop = (node: HTMLElement | null) => {
  node?.focus({ preventScroll: true });
  node?.scrollIntoView({ block: "start" });
};

/** Whether the same thing has been on screen for a moment, so a press is meant for it. */
function useStill(what: string): boolean {
  const [still, setStill] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- waits on the clock, which no handler or render sees
  useEffect(() => {
    const timer = setTimeout(() => setStill(what), STILL_AFTER_MS);
    return () => clearTimeout(timer);
  }, [what]);
  return still === what;
}

function Suggestion({
  suggestion,
  current,
  still,
  inItsThread,
  onDecided,
  onRefused,
}: {
  readonly suggestion: MoorageInstructionsSuggestion;
  readonly current: MoorageInstructions;
  readonly still: boolean;
  readonly inItsThread: boolean;
  readonly onDecided: (now: MoorageInstructions, id: number) => void;
  readonly onRefused: () => void;
}) {
  const mayChange = useMayChangeProducts();
  const id = suggestionHash(suggestion.id);
  const found = useLocation({ select: ({ hash }) => hash === id });
  const [deciding, setDeciding] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const { by } = suggestion;
  const name = visibleText(by.name ?? "An agent");
  const outdated = suggestion.base !== current.version;
  const decide = async (decision: "approve" | "reject") => {
    setDeciding(true);
    const sent = await decideSuggestion({
      suggestion: suggestion.id,
      decision,
      expectedVersion: current.version,
    });
    setDeciding(false);
    if ("value" in sent) {
      toastManager.add({
        type: "success",
        title:
          decision === "approve"
            ? "Approved. Threads get it with their next message."
            : "Rejected. Nothing changed.",
      });
      onDecided(sent.value, suggestion.id);
      return;
    }
    setProblem(sent.problem);
    onRefused();
  };
  return (
    <section
      ref={found ? showFromTop : undefined}
      id={id}
      tabIndex={-1}
      aria-label="Suggestion from an agent"
      className="flex scroll-mt-4 flex-col gap-2 rounded-lg border border-decision/32 bg-decision/4 px-3 py-2.5 outline-none"
    >
      <p className="text-sm wrap-anywhere">
        <span className="font-medium">
          {by.thread === undefined || inItsThread ? (
            name
          ) : (
            <Link
              to="/$environmentId/$threadId"
              params={by.thread}
              className="underline-offset-2 hover:underline"
            >
              {name}
            </Link>
          )}
        </span>{" "}
        suggests a change,{" "}
        <span className="text-muted-foreground">
          <ArtifactAge at={new Date(suggestion.at).toISOString()} full />
          {suggestion.replaces ? ", in place of an earlier one" : ""}
        </span>
      </p>
      <p className="text-sm wrap-anywhere text-muted-foreground" dir="auto">
        {visibleText(suggestion.reason)}
      </p>
      <InstructionsDiff before={current.text} after={suggestion.text} />
      {hidesCharacters(suggestion.text) ? (
        <p className="text-xs text-warning-foreground">
          It has hidden characters, shown as ‹U+…›. Agents would read them. Reject it unless you
          know why they are there.
        </p>
      ) : null}
      {outdated ? (
        <p className="text-xs text-warning-foreground">
          It was written for version {suggestion.base}, and version {current.version} is in use now.
          Approving it puts all of its text in place of what is in use, as shown above.
        </p>
      ) : null}
      {problem === null ? null : (
        <p role="alert" className="text-xs text-destructive-foreground">
          {problem}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          disabled={!mayChange || deciding || !still}
          onClick={() => void decide("approve")}
        >
          {outdated ? "Approve anyway" : "Approve"}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={!mayChange || deciding || !still}
          onClick={() => void decide("reject")}
        >
          Reject
        </Button>
      </div>
    </section>
  );
}

/** What agents want the instructions to say, for a person to approve or reject. */
export function InstructionsSuggestions({
  current,
  suggestions,
  inItsThread = false,
  onDecided,
  onRefused,
}: {
  readonly current: MoorageInstructions;
  readonly suggestions: ReadonlyArray<MoorageInstructionsSuggestion>;
  /** Shown in the thread that made them, which then needs no link. */
  readonly inItsThread?: boolean;
  readonly onDecided: (now: MoorageInstructions) => void;
  readonly onRefused: () => void;
}) {
  // A decided one goes at once, before the server is asked again.
  const [decided, setDecided] = useState<ReadonlySet<number>>(new Set());
  const waiting = suggestions.filter(({ id }) => !decided.has(id));
  // Another one can move under the pointer when one comes or goes, or say something else when the
  // text in use changes.
  const still = useStill([current.version, ...waiting.map(({ id }) => id)].join());
  return waiting.map((suggestion) => (
    <Suggestion
      key={suggestion.id}
      suggestion={suggestion}
      current={current}
      still={still}
      inItsThread={inItsThread}
      onDecided={(now, id) => {
        setDecided((before) => new Set(before).add(id));
        onDecided(now);
      }}
      onRefused={onRefused}
    />
  ));
}
