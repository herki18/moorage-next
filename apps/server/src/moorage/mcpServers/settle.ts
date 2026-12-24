import type { McpServerProjectOverride, McpServerTransport } from "@t3tools/contracts/agentTools";

import { keyNames, keysIn, transportDigest, withKeys } from "./serverKeys.ts";

/** What is remembered of a server a project was given. */
export interface Placed {
  readonly state: "given" | "own" | "removed";
  /** The digest of the server as its owner had it. */
  readonly given: string;
  /** The digest of the same one as the settings held it. */
  readonly held: string;
}

export type Settled =
  /** The settings are right as they are. A null `placed` forgets the row. */
  | { readonly write: "nothing"; readonly placed: Placed | null; readonly waiting: boolean }
  | { readonly write: "server"; readonly transport: McpServerTransport }
  /** Takes the given server out of the project. */
  | { readonly write: "removal"; readonly waiting: boolean };

/**
 * What to do with one server name in one project's settings. A server a person has there, changed
 * there or removed there is theirs, and stays as they left it until they ask for the given one.
 */
export function settle({
  wanted,
  keys,
  keysFirst,
  entry,
  placed,
}: {
  /** The owner's server, without keys; undefined when the project is to have none of this name. */
  readonly wanted: McpServerTransport | undefined;
  /** This computer's keys for it. */
  readonly keys: ReadonlyMap<string, string>;
  /** The keys were just set or forgotten, so they win over those the project's settings hold. */
  readonly keysFirst: boolean;
  /** The project's own entry in the settings. */
  readonly entry: McpServerProjectOverride | undefined;
  readonly placed: Placed | undefined;
}): Settled {
  const there = entry?.transport;
  const untouched =
    placed !== undefined && there !== undefined && transportDigest(there) === placed.held;
  if (wanted === undefined)
    return untouched && placed.state === "given"
      ? { write: "removal", waiting: false }
      : { write: "nothing", placed: null, waiting: false };

  const given = transportDigest(wanted);
  if (there !== undefined && !untouched)
    return {
      write: "nothing",
      placed: { state: "own", given, held: placed?.held ?? "" },
      waiting: false,
    };
  if (there === undefined && placed !== undefined && placed.state !== "own")
    return { write: "nothing", placed: { ...placed, state: "removed" }, waiting: false };

  const held = untouched ? keysIn(there) : new Map<string, string>();
  const full = keysFirst ? keys : new Map([...keys, ...held]);
  if (keyNames(wanted).some((name) => !full.has(name)))
    // Without its keys the old one goes on working, unless its keys are what was forgotten.
    return untouched && keysFirst
      ? { write: "removal", waiting: true }
      : { write: "nothing", placed: untouched ? placed : null, waiting: true };
  const sameKeys = [...full].every(([name, key]) => held.get(name) === key);
  if (untouched && placed.given === given && (!keysFirst || sameKeys))
    return { write: "nothing", placed: { ...placed, state: "given" }, waiting: false };
  return { write: "server", transport: withKeys(wanted, full) };
}
