/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type {
  MoorageInstructions,
  MoorageInstructionsSuggestion,
} from "@t3tools/contracts/moorageInstructions";
import { Link } from "@tanstack/react-router";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { ArtifactAge } from "../artifacts/ArtifactAge";
import { InstructionsDiff } from "./InstructionsDiff";
import { decideSuggestion } from "./instructions";
import { useMayChangeProducts } from "./store";

/** What an agent wants the instructions to say, for a person to approve or reject. */
export function InstructionsSuggestion({
  suggestion,
  current,
  onDecided,
  onRefused,
}: {
  readonly suggestion: MoorageInstructionsSuggestion;
  readonly current: MoorageInstructions;
  readonly onDecided: (now: MoorageInstructions) => void;
  readonly onRefused: () => void;
}) {
  const mayChange = useMayChangeProducts();
  const [deciding, setDeciding] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const { by } = suggestion;
  const outdated = suggestion.base !== current.version;
  const decide = async (decision: "approve" | "reject") => {
    setDeciding(true);
    const sent = await decideSuggestion({
      suggestion: suggestion.id,
      decision,
      expectedVersion: current.version,
    });
    setDeciding(false);
    if ("value" in sent) return onDecided(sent.value);
    setProblem(sent.problem);
    onRefused();
  };
  return (
    <section
      aria-label="Suggestion from an agent"
      className="flex flex-col gap-2 rounded-lg border border-decision/32 bg-decision/4 px-3 py-2.5"
    >
      <p className="text-sm">
        <span className="font-medium">
          {by.thread === undefined ? (
            (by.name ?? "An agent")
          ) : (
            <Link
              to="/$environmentId/$threadId"
              params={by.thread}
              className="underline-offset-2 hover:underline"
            >
              {by.name ?? "An agent"}
            </Link>
          )}
        </span>{" "}
        suggests a change,{" "}
        <span className="text-muted-foreground">
          <ArtifactAge at={new Date(suggestion.at).toISOString()} full />
        </span>
      </p>
      <p className="text-sm wrap-anywhere text-muted-foreground" dir="auto">
        {suggestion.reason}
      </p>
      <InstructionsDiff before={current.text} after={suggestion.text} />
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
        <Button size="sm" disabled={!mayChange || deciding} onClick={() => void decide("approve")}>
          {outdated ? "Approve anyway" : "Approve"}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={!mayChange || deciding}
          onClick={() => void decide("reject")}
        >
          Reject
        </Button>
      </div>
    </section>
  );
}
