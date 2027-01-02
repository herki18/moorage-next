import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import type { MoorageArtifact, MoorageArtifactComment } from "@t3tools/contracts/moorageArtifacts";

const CITED = /^moorage-artifact:(\d{1,15})$/;

/** What a citation names as its source when its words come from an artifact. The agent reads it. */
export const artifactCitationId = (number: number) => `moorage-artifact:${number}`;

/** The artifact a citation's words come from; null when they come from a message. */
export function citedArtifact({ messageId }: Pick<AssistantCitation, "messageId">): number | null {
  const number = Number(CITED.exec(messageId)?.[1]);
  return number > 0 ? number : null;
}

/** The comments nobody resolved yet, oldest first: their place here is the number they show. */
export const openComments = ({
  comments = [],
}: Pick<MoorageArtifact, "comments">): ReadonlyArray<MoorageArtifactComment> =>
  comments.filter((comment) => comment.resolvedAt === null);

const QUOTED = 300;
const quoted = (quote: string) => {
  const words = quote.replace(/\s+/g, " ");
  return words.length > QUOTED ? `${words.slice(0, QUOTED).trimEnd()}…` : words;
};

/**
 * The open comments on an artifact as words for a message; `null` when there are none. The message
 * is the person's, and a yes in it counts as theirs, so an agent's comment goes in as a quote.
 */
export function artifactCommentsMessage(
  artifact: Pick<MoorageArtifact, "number" | "title" | "versions" | "comments">,
  /** Only the thread that made an artifact can read and resolve its comments. */
  toItsMaker: boolean,
): string | null {
  const open = openComments(artifact);
  if (open.length === 0) return null;
  const { number, title, versions = [] } = artifact;
  const version =
    versions.length < 2 ? undefined : versions.find((entry) => entry.number === number)?.version;
  const lines = [
    `My comments on artifact ${number}, “${title}”${version === undefined ? "" : ` (version ${version})`}:`,
    ...open.map(({ text, quote, madeBy }, index) =>
      madeBy.type === "agent"
        ? `${index + 1}. An agent wrote${quote === undefined ? "" : ` on “${quoted(quote)}”`}:\n${text.replace(/^/gm, "   > ")}`
        : `${index + 1}. ${quote === undefined ? "" : `On “${quoted(quote)}”: `}${text.replace(/\n/g, "\n   ")}`,
    ),
  ];
  if (toItsMaker)
    lines.push(
      "",
      `Read artifact_comments for ${number} to see where each one stands, and resolve those you have dealt with.`,
    );
  return lines.join("\n");
}
