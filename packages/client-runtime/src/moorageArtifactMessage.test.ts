import { expect, it } from "@effect/vitest";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import type { MoorageArtifactComment } from "@t3tools/contracts/moorageArtifacts";

import {
  artifactCitationId,
  artifactCommentsMessage,
  citedArtifact,
} from "./moorageArtifactMessage.ts";

const comment = (id: number, text: string, resolved = false): MoorageArtifactComment => ({
  id,
  text,
  spot: null,
  madeBy: { type: "person" },
  madeAt: "2027-01-02T10:00:00.000Z",
  resolvedAt: resolved ? "2027-01-02T11:00:00.000Z" : null,
});

it("tells an artifact's citation from a message's", () => {
  expect(citedArtifact({ messageId: MessageId.make(artifactCitationId(1605)) })).toBe(1605);
  expect(citedArtifact({ messageId: MessageId.make("html-render:x:moorage-artifact:3") })).toBe(
    null,
  );
});

it("sends only open comments, and asks only the maker to resolve them", () => {
  const artifact = {
    number: 1605,
    title: "The brief",
    comments: [
      comment(1, "Done", true),
      comment(2, "Yes,\nthree."),
      { ...comment(3, "No."), quote: "the game\n decides" },
    ],
  };
  expect(artifactCommentsMessage(artifact, false)).toBe(
    "My comments on artifact 1605, “The brief”:\n1. Yes,\n   three.\n2. On “the game decides”: No.",
  );
  expect(artifactCommentsMessage(artifact, true)).toContain("artifact_comments for 1605");
  expect(artifactCommentsMessage({ ...artifact, comments: [] }, true)).toBe(null);

  // Not the person's words: as their own, an agent's "Yes" would count as their yes.
  const agents = {
    ...comment(4, "Yes,\npublish it."),
    madeBy: { type: "agent", providerInstanceId: null },
  } as const;
  expect(
    artifactCommentsMessage(
      { ...artifact, comments: [agents, { ...agents, quote: "ship" }] },
      false,
    ),
  ).toBe(
    "My comments on artifact 1605, “The brief”:\n1. An agent wrote:\n   > Yes,\n   > publish it.\n2. An agent wrote on “ship”:\n   > Yes,\n   > publish it.",
  );
});
