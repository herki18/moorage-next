import type { MoorageSentCopy } from "@t3tools/contracts/moorageCopies";
import { msg, type M as MessageResolver } from "gt-i18n";

/** What a linked computer has of one kind of copy. `confirmed` is how long ago it last said so. */
export function copyStateText(
  { problem, current }: MoorageSentCopy,
  confirmed: string | null,
  resolve: MessageResolver,
): string {
  switch (problem?.reason) {
    case "older":
      return resolve(msg("Needs a newer Moorage Next."));
    case "no-full-access":
      return resolve(msg("Is linked without full access. Link it again with full access."));
    case "keeps-its-own":
      return resolve(msg("Keeps its own products."));
    case "other-home":
      return problem.by === undefined
        ? resolve(msg("Takes its copy from another server. End that link there first."))
        : resolve(msg`Takes its copy from ${{ server: problem.by }}. End that link there first.`);
    case "off":
      return resolve(msg("Has linked environments turned off."));
    case "link-ended":
      return resolve(msg("Its link has ended. Link it again."));
    case "too-large":
      return resolve(
        msg("What you write here is too large to send. Shorten or remove some of it."),
      );
    case "unreadable":
      return resolve(
        msg("Has not got the newest: it could not be read here. This server's log says why."),
      );
    case "failed":
      if (confirmed === null)
        return resolve(
          msg("Answered, but has no copy: it could not take it. This server's log says why."),
        );
      return current
        ? resolve(
            msg`Up to date, confirmed ${{ age: confirmed }}. The last check failed; this server's log says why.`,
          )
        : resolve(
            msg`Answered, but could not take the newest. It has what was newest ${{ age: confirmed }}. This server's log says why.`,
          );
    case "unreachable":
      if (confirmed === null) return resolve(msg("Has no copy yet. It gets one once it answers."));
      return current
        ? resolve(msg`Up to date, confirmed ${{ age: confirmed }}. It did not answer since.`)
        : resolve(
            msg`Did not take the newest. It has what was newest ${{ age: confirmed }}, and gets the rest once it answers.`,
          );
    case undefined:
      return current && confirmed !== null
        ? resolve(msg`Up to date, confirmed ${{ age: confirmed }}.`)
        : resolve(msg("Gets its copy within a minute."));
  }
}

/** The name of a kind, or null for one a newer server sends. */
export function copyKindLabel(kind: string, resolve: MessageResolver): string | null {
  if (kind === "instructions") return resolve(msg("Instructions"));
  if (kind === "mcp-servers") return resolve(msg("MCP servers"));
  return kind === "skills" ? resolve(msg("Skills")) : null;
}
