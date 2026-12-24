import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type AgentMemoryLimit,
  AgentMemoryControlError,
  type AgentMemoryOverLimit,
  type AgentMemoryPage,
  type AgentMemoryRow,
  type AgentMemorySetLimitInput,
  type AgentMemorySetLimitResult,
} from "@t3tools/contracts/moorageMemory";
import type { TurnsPage } from "@t3tools/contracts/moorageTurns";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { type M, msg, part, plural } from "gt-i18n";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import type * as EnvironmentRegistry from "../connection/registry.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import { formatBuildBytes } from "./builds.ts";
import {
  type AtomCommandResult,
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "./runtime.ts";

const GB = 1024 ** 3;
const AGENTS_SHOWN = 5;
const isControlError = Schema.is(AgentMemoryControlError);
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const isUnavailableError = Schema.is(EnvironmentRpcUnavailableError);

export type AgentMemoryView =
  | { readonly state: "loading" | "offline" | "needs-update" }
  | { readonly state: "ok"; readonly page: AgentMemoryPage };

export function createAgentMemoryEnvironmentAtoms<R, ER>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>,
) {
  const page = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:moorage-memory:page",
    tag: WS_METHODS.moorageMemoryPage,
    idleTtlMs: 0,
  });
  return {
    view: Atom.family((environmentId: EnvironmentId) =>
      Atom.make((get): AgentMemoryView => {
        const presentation = get(presentationsAtom).get(environmentId);
        // Old numbers would look like those of now.
        if (presentation?.connection.phase !== "connected") return { state: "offline" };
        if (presentation.serverConfig === null) return { state: "loading" };
        if (presentation.serverConfig.environment.capabilities.moorageMemory !== true) {
          return { state: "needs-update" };
        }
        const current = AsyncResult.getOrElse(
          get(page({ environmentId, input: {} })),
          (): AgentMemoryPage | null => null,
        );
        return current === null ? { state: "loading" } : { state: "ok", page: current };
      }).pipe(Atom.withLabel(`moorage-memory-view:${environmentId}`)),
    ),
    setLimit: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-memory:set-limit",
      tag: WS_METHODS.moorageMemorySetLimit,
    }),
  };
}

export interface MemoryLimitChoice {
  /** Null for the default. */
  readonly bytes: number | null;
  readonly label: string;
}

export interface MemoryLimitRow {
  readonly of: AgentMemorySetLimitInput["of"];
  readonly label: string;
  readonly facts: string;
  readonly chosen: MemoryLimitChoice;
  readonly choices: ReadonlyArray<MemoryLimitChoice>;
  /**
   * Why nobody can change it here. Null where somebody can, and empty where the page says why above
   * all limits.
   */
  readonly fixedBy: string | null;
}

const STEPS = [2, 3, 4, 6, 8, 10, 12, 16, 20, 24, 32, 40, 48, 64, 96, 128, 192, 256, 384, 512];

function choicesOf(
  limit: Pick<AgentMemoryLimit, "chosen" | "counts" | "least" | "most">,
  defaultLabel: string,
): Pick<MemoryLimitRow, "chosen" | "choices"> {
  const { chosen, counts, least, most } = limit;
  const own = chosen === null ? [] : [counts];
  const sizes = new Set([
    ...STEPS.map((step) => step * GB).filter((size) => size >= least && size <= most),
    ...own,
  ]);
  const choices: ReadonlyArray<MemoryLimitChoice> = [
    { bytes: null, label: defaultLabel },
    ...[...sizes]
      .sort((left, right) => left - right)
      .map((bytes) => ({ bytes, label: formatBuildBytes(bytes) })),
  ];
  const current = choices.find(({ bytes }) => bytes === (chosen === null ? null : counts));
  return { choices, chosen: current ?? { bytes: null, label: defaultLabel } };
}

const managedText = (organization: string | null, resolve: M) =>
  organization === null ? null : resolve(msg`${{ organization }} sets this limit.`);

/** For the bar of memory in use, where only that may be shown. */
export const agentsMemoryInUse = (view: AgentMemoryView): number | null =>
  view.state !== "ok" || view.page.agents === null || view.page.agents.isReserved
    ? null
    : view.page.agents.together.used;

/** One line per limit, with what is used of it at this moment. */
export function memoryLimitRows(
  { agents, buildsManagedBy }: AgentMemoryPage,
  turns: TurnsPage,
  resolve: M,
): ReadonlyArray<MemoryLimitRow> {
  const rows: Array<MemoryLimitRow> = [];
  const withDefault = (facts: string, limit: AgentMemoryLimit) =>
    limit.chosen === null
      ? facts
      : `${facts} · ${resolve(msg`default ${{ size: formatBuildBytes(limit.default) }}`)}`;
  const usual = (limit: AgentMemoryLimit) =>
    resolve(msg`Default (${{ size: formatBuildBytes(limit.default) }})`);
  if (agents !== null) {
    const { one, all, each, together } = agents;
    const fixedBy = managedText(agents.managedBy, resolve);
    const [largest] = each;
    // What the system applies, which differs from the setting while it refuses a change.
    const most = formatBuildBytes(largest?.limit ?? one.counts);
    rows.push(
      {
        of: "one-agent",
        label: resolve(msg("One agent and what it starts")),
        facts: withDefault(
          largest === undefined || largest.used === 0
            ? resolve(msg`Up to ${{ size: most }}`)
            : resolve(
                msg`The largest uses ${{ used: formatBuildBytes(largest.used) }} of ${{ most }}`,
              ),
          one,
        ),
        ...choicesOf(one, usual(one)),
        fixedBy,
      },
      {
        of: "all-agents",
        label: resolve(msg("All agents together")),
        facts: withDefault(
          resolve(
            msg`${{ used: formatBuildBytes(together.used) }} of ${{ total: formatBuildBytes(together.limit ?? all.counts) }} in use`,
          ),
          all,
        ),
        ...choicesOf(all, usual(all)),
        fixedBy,
      },
    );
  }
  if (turns.status === "ok" && turns.memoryLimit !== undefined) {
    const limit = turns.memoryLimit;
    const used = formatBuildBytes(
      turns.commands.reduce((sum, command) => sum + (command.used ?? 0), 0),
    );
    rows.push({
      of: "builds",
      label: resolve(msg("Builds and other heavy commands together")),
      facts:
        limit === null
          ? resolve(msg`${{ used }} in use, as much as is free`)
          : resolve(msg`${{ used }} of ${{ total: formatBuildBytes(limit) }} in use`),
      ...choicesOf(
        { chosen: limit, counts: limit ?? 0, least: GB, most: turns.memory.total },
        resolve(msg("No limit")),
      ),
      fixedBy:
        // The page says it once, above all limits.
        managedText(buildsManagedBy, resolve) ?? (turns.limitsKeptBy === null ? null : ""),
    });
  }
  return rows;
}

/** Under the limits: what they do on that system, a refused change, and memory moved out to disk. */
export function memoryNotes({ agents, swap }: AgentMemoryPage, resolve: M) {
  const fromAgents = agents?.together.swap ?? null;
  const used = swap === null ? "" : formatBuildBytes(swap.used);
  const total = swap === null ? "" : formatBuildBytes(swap.total);
  const keepsFree = agents?.keepsFree;
  const programs = agents?.notHeld?.join(", ") ?? "";
  return {
    limits: resolve(
      agents === null
        ? msg("This computer can't hold agents to a memory limit.")
        : agents.isReserved
          ? msg(
              "When agents reach a limit, Windows gives them no more memory, and most programs then end by themselves. Ended shows what it was. What programs have reserved counts, also what they don't use yet, so these figures can be higher than the memory in use. Terminals you opened don't count.",
            )
          : msg(
              "When agents reach a limit, the system ends the largest program among them, and the agent usually goes on. Ended shows what it was. Terminals you opened count for all agents together. Heavy commands wait until they fit their limit instead, and none that runs is ended for it.",
            ),
    ),
    room:
      keepsFree === undefined
        ? null
        : resolve(
            msg`The defaults follow from how much memory this computer has. They can be more than other programs leave free, so when less than ${{ size: formatBuildBytes(keepsFree) }} is free on the whole computer, of the programs that agents started the one that uses the most memory is ended, whatever the limits say. Programs that use less than 1 GB and the agents themselves are spared. If that frees little, the others are left alone for 10 minutes, unless they grow.`,
          ),
    notHeld:
      programs === ""
        ? null
        : resolve(
            msg`Agents started these programs, but Windows doesn't let the limits hold them: ${{ programs }}.`,
          ),
    refused:
      agents?.isRefused === true
        ? resolve(
            msg(
              "The system refused the last change for now. The figures show the limits that still count. It is tried again when the next agent starts.",
            ),
          )
        : null,
    swap:
      swap === null
        ? null
        : fromAgents === null || fromAgents === 0
          ? resolve(msg`Moved to disk to make room (swap): ${{ used }} of ${{ total }}.`)
          : resolve(
              msg`Moved to disk to make room (swap): ${{ used }} of ${{ total }}, ${{ agents: formatBuildBytes(fromAgents) }} of it by agents.`,
            ),
  };
}

export const agentsShown = (each: ReadonlyArray<AgentMemoryRow>, showsAll: boolean) =>
  showsAll ? each : each.slice(0, AGENTS_SHOWN);

/** Where there is little room, the limit is left out: it stands above, and is the same for each. */
export function describeAgentMemoryRow(
  { used, swap, limit }: AgentMemoryRow,
  resolve: M,
  showsLimit = true,
): string {
  const size = formatBuildBytes(used);
  const share =
    used === 0
      ? resolve(msg("less than 0.1 GB"))
      : limit === null || !showsLimit
        ? size
        : resolve(msg`${{ used: size }} of ${{ total: formatBuildBytes(limit) }}`);
  return swap === null || swap === 0
    ? share
    : `${share} · ${resolve(msg`${{ size: formatBuildBytes(swap) }} on disk`)}`;
}

/** Asked before a limit that the system would make room for by ending programs. */
export function describeWouldEnd(
  bytes: number | null,
  isReserved: boolean,
  over: AgentMemoryOverLimit,
  resolve: M,
) {
  const agents = over.agents.length;
  const most = formatBuildBytes(
    agents === 0 ? (over.together ?? 0) : Math.max(...over.agents.map(({ used }) => used)),
  );
  return {
    title:
      bytes === null
        ? resolve(msg("Go back to the default?"))
        : resolve(msg`Set the limit to ${{ size: formatBuildBytes(bytes) }}?`),
    message: isReserved
      ? resolve(
          msg`Agents have reserved up to ${{ used: most }} now, which is more. Their programs then get no more memory, and may fail.`,
        )
      : agents === 0
        ? resolve(
            msg`All agents together use ${{ used: most }} now, which is more. The system may end their largest programs at once, and what those were doing is lost.`,
          )
        : resolve(
            msg`${plural(
              { agents },
              {
                one: part`An agent uses ${{ used: most }} now, which is more. The system may end its largest programs at once, and what those were doing is lost.`,
                other: part`${{ agents }} agents use more now, up to ${{ used: most }}. The system may end their largest programs at once, and what those were doing is lost.`,
              },
            )}`,
          ),
    confirm: resolve(msg("Set it anyway")),
  };
}

function formatMemoryError(error: unknown, resolve: M): string {
  if (isControlError(error)) {
    switch (error.reason) {
      case "not-supported":
        return resolve(msg("This computer can't do that."));
      case "out-of-range":
        return resolve(msg("That limit no longer fits this computer. Choose another one."));
      case "managed":
        return resolve(msg("Your organization sets this limit."));
      case "refused":
        return resolve(
          msg("It is saved, but the system refused it for now. The page shows what still counts."),
        );
      case "kept-elsewhere":
        return resolve(
          msg("This limit can't be changed here at the moment. The reason is shown below it."),
        );
      case "failed":
        return resolve(msg("It could not be saved on this computer."));
    }
  }
  if (isAuthorizationError(error)) {
    return resolve(msg("You are not allowed to change this on this computer."));
  }
  if (isUnavailableError(error)) {
    return resolve(msg("Could not reach this computer. Reconnect and try again."));
  }
  return resolve(msg("Something went wrong. Try again."));
}

/**
 * Sets a limit, after asking when the computer says that it would end something. Gives the text of
 * a failure, or null when it worked or the person changed their mind.
 */
export async function changeMemoryLimit(input: {
  readonly of: AgentMemorySetLimitInput["of"];
  readonly bytes: number | null;
  readonly isReserved: boolean;
  readonly resolve: M;
  readonly setLimit: (
    input: AgentMemorySetLimitInput,
  ) => Promise<AtomCommandResult<AgentMemorySetLimitResult, unknown>>;
  readonly confirm: (question: ReturnType<typeof describeWouldEnd>) => Promise<boolean>;
}): Promise<string | null> {
  const { of, bytes, isReserved, resolve } = input;
  let result = await input.setLimit({ of, bytes, agreed: null });
  // More than once when agents grew, or others came, while the person thought about it.
  while (result._tag === "Success" && result.value._tag === "WouldEnd") {
    const { agents, together } = result.value;
    const over = { agents, together };
    if (!(await input.confirm(describeWouldEnd(bytes, isReserved, over, resolve)))) return null;
    result = await input.setLimit({ of, bytes, agreed: over });
  }
  return result._tag === "Success" || isAtomCommandInterrupted(result)
    ? null
    : formatMemoryError(squashAtomCommandFailure(result), resolve);
}
