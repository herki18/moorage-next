import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentPlatformOs } from "@t3tools/contracts/environment";
import {
  type AgentMemoryEnd,
  type EndedTurn,
  TurnsControlError,
  type TurnCommand,
  type TurnProject,
  type TurnsCounts,
  type TurnsPage,
  type TurnsPageUpdate,
  type TurnWhy,
} from "@t3tools/contracts/moorageTurns";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, type M } from "gt-i18n";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import type * as EnvironmentRegistry from "../connection/registry.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import { formatBuildBytes, formatBuildDuration } from "./builds.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "./runtime.ts";

const isTurnsControlError = Schema.is(TurnsControlError);
const isEnvironmentAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const isEnvironmentRpcUnavailableError = Schema.is(EnvironmentRpcUnavailableError);

type Presentations = ReadonlyMap<EnvironmentId, EnvironmentPresentation>;

export type TurnsView =
  | { readonly state: "loading" | "offline" | "needs-update" }
  | { readonly state: "ok"; readonly page: TurnsPage; readonly os: ExecutionEnvironmentPlatformOs };

/** One computer as the switch for all of them sees it. */
export interface TurnsComputer {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly state: "on" | "off" | "not-installed" | Exclude<TurnsView["state"], "ok">;
}

/** Null where the server can be asked. An older one has no methods for this. */
function unreachableState(
  presentation: EnvironmentPresentation | undefined,
): Exclude<TurnsView["state"], "ok"> | null {
  if (presentation?.connection.phase !== "connected") return "offline";
  if (presentation.serverConfig === null) return "loading";
  return presentation.serverConfig.environment.capabilities.moorageTurns === true
    ? null
    : "needs-update";
}

/** The first update is whole, and what follows only has what changed. */
export function withTurnsUpdate(current: TurnsPage | null, update: TurnsPageUpdate): TurnsPage {
  const { commandChanges, endedChanges, ...parts } = update;
  const next = { ...current, ...parts } as TurnsPage;
  if (commandChanges === undefined && endedChanges === undefined) return next;
  const commands = new Map(
    [...next.commands, ...(commandChanges?.changed ?? [])].map((command) => [command.id, command]),
  );
  const gone = new Set(endedChanges?.gone);
  return {
    ...next,
    commands:
      commandChanges === undefined
        ? next.commands
        : commandChanges.order.flatMap((id) => commands.get(id) ?? []),
    ended:
      endedChanges === undefined
        ? next.ended
        : [...endedChanges.added, ...next.ended.filter(({ id }) => !gone.has(id))],
  };
}

export function createTurnsEnvironmentAtoms<R, ER>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  presentationsAtom: Atom.Atom<Presentations>,
) {
  const counts = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:moorage-turns:counts",
    tag: WS_METHODS.moorageTurnsCounts,
    idleTtlMs: 0,
  });
  const page = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:moorage-turns:page",
    tag: WS_METHODS.moorageTurnsPage,
    idleTtlMs: 0,
    transform: (updates) =>
      updates.pipe(
        Stream.scan(() => null as TurnsPage | null, withTurnsUpdate),
        Stream.filter((current): current is TurnsPage => current !== null),
      ),
  });
  const countsOf = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): TurnsCounts | Exclude<TurnsView["state"], "ok"> => {
      const state = unreachableState(get(presentationsAtom).get(environmentId));
      if (state !== null) return state;
      return AsyncResult.getOrElse(
        get(counts({ environmentId, input: {} })),
        () => "loading" as const,
      );
    }).pipe(Atom.withLabel(`moorage-turns-counts:${environmentId}`)),
  );
  return {
    /** Null where there is nothing to count. */
    counts: Atom.family((environmentId: EnvironmentId) =>
      Atom.make((get): TurnsCounts | null => {
        const value = get(countsOf(environmentId));
        return typeof value === "string" ? null : value;
      }).pipe(Atom.withLabel(`moorage-turns-known-counts:${environmentId}`)),
    ),
    computers: Atom.make((get): ReadonlyArray<TurnsComputer> =>
      [...get(presentationsAtom)].map(([environmentId, presentation]) => {
        const value = get(countsOf(environmentId));
        const name = presentation.entry.target.label;
        if (typeof value === "string") return { environmentId, name, state: value };
        if (value.status !== "ok") return { environmentId, name, state: value.status };
        return { environmentId, name, state: value.off ? "off" : "on" };
      }),
    ).pipe(Atom.withLabel("moorage-turns-computers")),
    view: Atom.family((environmentId: EnvironmentId) =>
      Atom.make((get): TurnsView => {
        const presentation = get(presentationsAtom).get(environmentId);
        const state = unreachableState(presentation);
        if (state !== null) return { state };
        const os = presentation?.serverConfig?.environment.platform.os ?? "unknown";
        const current = AsyncResult.getOrElse(
          get(page({ environmentId, input: { takesChanges: true } })),
          (): TurnsPage | null => null,
        );
        return current === null ? { state: "loading" } : { state: "ok", page: current, os };
      }).pipe(Atom.withLabel(`moorage-turns-view:${environmentId}`)),
    ),
    stop: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-turns:stop",
      tag: WS_METHODS.moorageTurnsStop,
    }),
    setLimit: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-turns:set-limit",
      tag: WS_METHODS.moorageTurnsSetLimit,
    }),
    setOff: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-turns:set-off",
      tag: WS_METHODS.moorageTurnsSetOff,
    }),
  };
}

export interface TurnPlaces {
  /** Null for all kinds together. */
  readonly kind: string | null;
  readonly used: number;
  /** Null without a limit of its own. */
  readonly count: number | null;
}

type ProjectOf = Pick<TurnCommand, "projectId" | "project">;
const isOf =
  (project: TurnProject | null) =>
  (item: ProjectOf): boolean =>
    project === null || (item.projectId === project.id && item.project === project.name);

/** One that does nothing has lent its place to others, and one within another has none. */
const holdsPlace = (command: TurnCommand) =>
  command.started !== null && command.idle === null && !command.paused && !command.inside;

/** All kinds together first, then every kind with a limit, in line, or seen lately. */
export function turnPlaces(page: TurnsPage, project: TurnProject | null): Array<TurnPlaces> {
  const limits = project ?? page;
  const isMine = isOf(project);
  const holding = page.commands.filter((command) => isMine(command) && holdsPlace(command));
  const kinds = new Set([
    ...Object.keys(limits.kinds),
    ...[...page.commands, ...page.ended].filter(isMine).map(({ kind }) => kind),
  ]);
  return [
    {
      kind: null,
      used: holding.filter((command) => !command.isSmall).length,
      count: limits.total,
    },
    ...[...kinds].sort().map((kind) => ({
      kind,
      used: holding.filter((command) => command.kind === kind).length,
      count: limits.kinds[kind] ?? null,
    })),
  ];
}

/** What a new limit starts at: as many as may run now, so nothing changes until it is lowered. */
export const firstTurnLimit = (page: TurnsPage, kind: string | null) =>
  (kind === null ? undefined : page.kinds[kind]) ?? page.total;

export const hasOwnTurnLimits = ({ total, kinds }: TurnProject) =>
  total !== null || Object.keys(kinds).length > 0;

const usedBy = (commands: ReadonlyArray<{ readonly used: number | null }>) =>
  commands.reduce((sum, { used }) => sum + (used ?? 0), 0);

/** `agentsUse` is what all agents hold, or null where that isn't known. */
export function turnsMemory({ memory, commands, loose }: TurnsPage, agentsUse: number | null) {
  const inUse = Math.max(0, memory.total - memory.available);
  // Memory that programs share is counted for each of them.
  const heavy = Math.min(usedBy([...commands, ...loose]), inUse);
  // Those without a number of their own run among the agents, and are in their sum as well.
  const among = usedBy([...commands.filter(({ asks }) => asks === null), ...loose]);
  const agents =
    agentsUse === null ? null : Math.min(Math.max(0, agentsUse - among), inUse - heavy);
  return { heavy, agents, other: inUse - heavy - (agents ?? 0), total: memory.total };
}

export const formatTurnSeconds = (seconds: number) =>
  seconds < 60 ? `${Math.max(0, Math.floor(seconds))}s` : formatBuildDuration(seconds * 1000);

export const turnKindLabel = (kind: string | null, resolve: M) =>
  kind ?? resolve(msg("All heavy commands"));

export function describeTurnPlaces({ used, count }: TurnPlaces, resolve: M): string {
  if (count === null) return resolve(msg`${{ used }} running, no limit of its own`);
  return count === 0
    ? resolve(msg`${{ used }} of 0 in use, so nothing new starts`)
    : resolve(msg`${{ used }} of ${{ count }} in use`);
}

/** Set for a running command that makes no progress. */
export function describeTurnStall(
  command: TurnCommand,
  nowSeconds: number,
  resolve: M,
): string | null {
  if (command.started === null) return null;
  if (command.idle !== null) {
    const minutes = Math.max(1, Math.floor((nowSeconds - command.idle) / 60));
    return resolve(msg`Has done nothing for ${{ minutes }} min. It may be stuck.`);
  }
  return command.paused
    ? resolve(msg("Paused. Others may take its place until it goes on."))
    : null;
}

/** What a command asked for says little when earlier runs used less. */
export function describeTurnNeeds(command: TurnCommand, resolve: M): string | null {
  const { asks, needs, isSmall } = command;
  if (isSmall) return resolve(msg("Uses so little that it doesn't count in the total."));
  return asks !== null && needs !== null && needs < asks
    ? resolve(
        msg`Usually needs less than it asked for, so ${{ needs: formatBuildBytes(needs) }} are kept for it.`,
      )
    : null;
}

/** Null when the switch and the limits of a project count for nothing else. */
export const describeSubmodules = ({ submodules }: TurnProject, resolve: M): string | null =>
  submodules.length === 0
    ? null
    : resolve(msg`Also counts for its submodules: ${{ names: submodules.join(", ") }}`);

/** "Amber, Moorage (2)" */
const listed = (names: ReadonlyArray<string>) =>
  [...Map.groupBy(names, (name) => name)]
    .map(([name, { length }]) => (length > 1 ? `${name} (${length})` : name))
    .join(", ");

/** Null for a reason only a newer version knows. */
function describeWhy(why: TurnWhy, resolve: M): string | null {
  const { code, used = 0, allowed = 0, running = [], needs = 0, free = 0 } = why;
  const projects = listed(running);
  switch (code) {
    case "kind-full":
      return resolve(msg`${{ used }} of ${{ allowed }} of this kind running: ${{ projects }}`);
    case "total-full":
      return resolve(msg`${{ used }} of ${{ allowed }} heavy commands running: ${{ projects }}`);
    case "project-full":
      return resolve(msg`${{ used }} of ${{ allowed }} allowed for this project are running`);
    case "needs-memory":
      return resolve(
        msg`needs ${{ needs: formatBuildBytes(needs) }} of memory, ${{ free: formatBuildBytes(free) }} is free`,
      );
    case "memory-full":
      return resolve(
        msg`needs ${{ needs: formatBuildBytes(needs) }} of memory, ${{ used: formatBuildBytes(used) }} of the ${{ allowed: formatBuildBytes(allowed) }} for heavy commands are in use or kept`,
      );
    case "behind-older":
      return resolve(
        msg`${{ free: formatBuildBytes(free) }} of memory is free, but kept for an older one in line`,
      );
    case "held":
      return resolve(msg("the limit is set to 0, so nothing new starts"));
    default:
      return null;
  }
}

/** The same in a few words, for a narrow column. */
export function describeTurnWaitShortly(
  { why, kind, project }: Pick<TurnCommand, "why" | "kind" | "project">,
  resolve: M,
): string {
  const { used = 0, allowed = 0, needs = 0 } = why ?? {};
  switch (why?.code) {
    case "kind-full":
    case "total-full":
    case "project-full": {
      const name =
        why.code === "kind-full"
          ? kind
          : why.code === "project-full"
            ? project
            : resolve(msg("all kinds"));
      return resolve(msg`${{ name }}: ${{ used }} of ${{ allowed }} running`);
    }
    case "needs-memory":
    case "memory-full":
      return resolve(msg`needs ${{ size: formatBuildBytes(needs) }}`);
    case "behind-older":
      return resolve(msg("after an older one"));
    case "held":
      return resolve(msg("limit is 0"));
    default:
      return resolve(msg("in line"));
  }
}

export function describeTurnWait(position: number, why: TurnWhy | null, resolve: M): string {
  // One started by a `turn` from before this page gives no reason either.
  const reason = why === null ? null : describeWhy(why, resolve);
  return reason === null
    ? resolve(msg`Number ${{ position }} in line`)
    : resolve(msg`Number ${{ position }} in line: ${{ why: reason }}`);
}

export function describeTurnEnd({ how, code, outOfMemory }: EndedTurn, resolve: M): string {
  switch (how) {
    case "ok":
      return outOfMemory
        ? resolve(msg("Finished, but one of its programs was ended because memory ran out"))
        : resolve(msg("Finished"));
    case "failed":
      return resolve(msg`Failed with exit code ${{ code }}`);
    case "stopped":
      return resolve(msg("Stopped by someone"));
    case "ended-from-outside":
      return resolve(msg("Ended by the program that started it"));
    case "out-of-memory":
      return resolve(msg("Ended because it used more memory than it asked for"));
    case "removed":
      return resolve(msg("Removed before it started"));
    case "gave-up":
      return resolve(msg("Never started: the program that asked for it gave up waiting"));
    case "not-started":
      return resolve(msg("Could not be started"));
    case "killed":
      return resolve(msg("Killed"));
    default:
      return resolve(msg("Ended"));
  }
}

/** A failure in one or two words, and other ends too. */
export function describeTurnResult({ how, code, outOfMemory }: EndedTurn, resolve: M): string {
  if (outOfMemory || how === "out-of-memory") return resolve(msg("Out of memory"));
  switch (how) {
    case "ok":
      return resolve(msg("OK"));
    case "failed":
      return resolve(msg`Exit code ${{ code }}`);
    case "stopped":
      return resolve(msg("Stopped"));
    case "removed":
      return resolve(msg("Removed"));
    case "gave-up":
      return resolve(msg("Gave up waiting"));
    case "not-started":
      return resolve(msg("Not started"));
    case "killed":
      return resolve(msg("Killed"));
    default:
      return resolve(msg("Ended"));
  }
}

const dayFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
/** The time alone for one of today. */
export function formatTurnTime(seconds: number, nowSeconds: number): string {
  const [day, today] = [seconds, nowSeconds].map((at) => dayFormat.format(at * 1000));
  const time = timeFormat.format(seconds * 1000);
  return day === today ? time : `${day}, ${time}`;
}

/** How long it waited, and what it used of what it asked for. */
export function describeTurnUse(command: EndedTurn, resolve: M): ReadonlyArray<string> {
  const { waited, asks, peak, processor, why = null } = command;
  const reason = why === null ? null : describeWhy(why, resolve);
  return [
    waited === 0
      ? resolve(msg("no wait"))
      : resolve(
          msg({
            context: "a wait that is over",
          })`waited ${{ duration: formatTurnSeconds(waited) }}`,
        ),
    ...(reason === null ? [] : [resolve(msg`last reason: ${{ why: reason }}`)]),
    ...(peak === null
      ? []
      : [
          asks === null
            ? resolve(msg`at most ${{ peak: formatBuildBytes(peak) }} of memory`)
            : resolve(
                msg`at most ${{ peak: formatBuildBytes(peak) }} of the ${{ asks: formatBuildBytes(asks) }} it asked for`,
              ),
        ]),
    ...(processor === null
      ? []
      : [resolve(msg`${{ time: formatTurnSeconds(processor / 1000) }} of processor time`)]),
  ];
}

/** The end of the agent itself is said in words. */
export const endedProgram = ({ program, agentEnded }: AgentMemoryEnd) =>
  agentEnded === true ? "" : (program ?? "");

/** Windows ends nothing at a limit: it refuses, and the program then ends by itself. */
export function describeAgentMemoryEnd(
  end: AgentMemoryEnd,
  resolve: M,
  os: ExecutionEnvironmentPlatformOs,
): string {
  const { count, limit } = end;
  const isWindows = os === "windows" && end.reached !== "computer";
  const what = resolve(
    end.agentEnded === true
      ? isWindows
        ? msg("The agent got no more memory from Windows and ended.")
        : msg("The system ended the agent itself.")
      : count === 1
        ? isWindows
          ? msg("A program it had started got no more memory from Windows and ended.")
          : msg("The system ended a program it had started.")
        : isWindows
          ? msg`${{ count }} programs it had started got no more memory from Windows and ended.`
          : msg`The system ended ${{ count }} programs it had started.`,
  );
  const size = limit === null ? null : formatBuildBytes(limit);
  const why = {
    agent:
      size === null
        ? msg("The agent reached its memory limit.")
        : msg`The agent reached its memory limit of ${{ size }}.`,
    "all-agents":
      size === null
        ? msg("All agents together reached their memory limit.")
        : msg`All agents together reached their memory limit of ${{ size }}.`,
    computer: msg("The computer ran out of memory."),
  }[end.reached];
  return `${what} ${resolve(why)}`;
}

export function describeTurnsState(
  state: "offline" | "needs-update" | "not-installed",
  computer: string,
  resolve: M,
  os: ExecutionEnvironmentPlatformOs = "unknown",
): { readonly title: string; readonly detail: string } {
  const system = { windows: "Windows", darwin: "macOS", linux: undefined, unknown: undefined }[os];
  switch (state) {
    case "offline":
      return {
        title: resolve(msg`${{ computer }} is offline.`),
        detail: resolve(msg("What runs and waits there shows again once it is connected.")),
      };
    case "needs-update":
      return {
        title: resolve(msg`Moorage Next on ${{ computer }} needs an update.`),
        detail: resolve(msg("Its version doesn't tell yet which heavy commands take turns there.")),
      };
    case "not-installed":
      return {
        title: resolve(msg`Heavy commands don't take turns on ${{ computer }}.`),
        detail:
          system === undefined
            ? resolve(
                msg("The turn program isn't available there. It comes with Moorage Next on Linux."),
              )
            : os === "windows"
              ? resolve(
                  msg(
                    "Taking turns doesn't work on Windows yet. The limits on workers and on memory for agents do work there: you find them under Limits.",
                  ),
                )
              : resolve(
                  msg`Taking turns doesn't work on ${{ system }} yet. The limit on workers for agents' tests and builds does work there: you find it under Limits.`,
                ),
      };
  }
}

/** Null when the limits can be changed here. */
export function describeLimitsKeptBy(keptBy: TurnsPage["limitsKeptBy"], resolve: M): string | null {
  switch (keptBy) {
    case null:
      return null;
    case "damaged":
      return resolve(
        msg(
          "The file with these limits can't be read, so it was left alone and the usual limits count: ~/.config/turn/settings.json. Correct or remove it.",
        ),
      );
    case "newer":
      return resolve(
        msg(
          "A newer Moorage Next wrote these limits, so they were left alone. Change them there, or update this one.",
        ),
      );
    case "shared-limit":
      return resolve(
        msg(
          "Somebody gave several projects one limit together in ~/.config/turn/settings.json. The page can't show that, so the file was left alone. Change it there.",
        ),
      );
    case "clones-differ":
      return resolve(
        msg(
          "Somebody gave clones of one project different limits in ~/.config/turn/settings.json. The page can't show that, so the file was left alone. Change it there.",
        ),
      );
    case "other-server":
      return resolve(
        msg("Another Moorage Next server on this computer keeps these limits. Change them there."),
      );
    case "installed-server":
      return resolve(
        msg(
          "This is a dev version. The Moorage Next installed on this computer keeps these limits. Change them there.",
        ),
      );
  }
}

/** The same choices as in Settings. 0 is no limit. */
export const AGENT_WORKER_CHOICES: ReadonlyArray<number | null> = [null, 1, 2, 4, 6, 8, 12, 16, 0];

export function describeAgentWorkers(
  setting: number | null,
  automatic: number,
  resolve: M,
): string {
  if (setting === null) return resolve(msg`Automatic (${{ workers: automatic }})`);
  return setting === 0 ? resolve(msg("No limit")) : resolve(msg`At most ${{ workers: setting }}`);
}

/** Which computers take turns, and which can't be asked. One line for each state there is. */
export function describeTurnsComputers(
  computers: ReadonlyArray<TurnsComputer>,
  resolve: M,
): ReadonlyArray<string> {
  const named = (...states: ReadonlyArray<TurnsComputer["state"]>) =>
    computers.flatMap(({ name, state }) => (states.includes(state) ? [name] : [])).join(", ");
  const lines = [
    [named("on"), (names: string) => msg`On: ${{ names }}`],
    [named("off"), (names: string) => msg`Off: ${{ names }}`],
    [named("offline", "loading"), (names: string) => msg`Not reached: ${{ names }}`],
    [named("needs-update"), (names: string) => msg`Needs an update first: ${{ names }}`],
    [named("not-installed"), (names: string) => msg`Can't take turns: ${{ names }}`],
  ] as const;
  return lines.flatMap(([names, line]) => (names === "" ? [] : [resolve(line(names))]));
}

function formatTurnsError(error: unknown, resolve: M): string {
  if (isTurnsControlError(error)) {
    switch (error.reason) {
      case "not-installed":
        return resolve(msg("The turn program isn't available on this computer."));
      case "not-in-line":
        return resolve(msg("It may have ended already."));
      case "still-running":
        return resolve(msg("It was asked to end, but still runs after 10 seconds."));
      case "left-alone":
        return resolve(msg("The file with the limits has to be corrected first. See Limits."));
      case "kept-elsewhere":
        return resolve(msg("Another Moorage Next server on this computer keeps these limits."));
      case "unknown-project":
        return resolve(msg("This computer doesn't know that project any more."));
      case "failed":
        return resolve(msg("It could not be saved on this computer."));
    }
  }
  if (isEnvironmentAuthorizationError(error)) {
    return resolve(msg("You are not allowed to change this on this computer."));
  }
  if (isEnvironmentRpcUnavailableError(error)) {
    return resolve(msg("Could not reach this computer. Reconnect and try again."));
  }
  return resolve(msg("Something went wrong. Try again."));
}

/** Null when it worked, or when the person moved on before it could. */
export const turnsFailureText = (result: AtomCommandResult<unknown, unknown>, resolve: M) =>
  result._tag === "Success" || isAtomCommandInterrupted(result)
    ? null
    : formatTurnsError(squashAtomCommandFailure(result), resolve);

/** Sets each computer that takes turns, and gives the names of those where that failed. */
export async function setTurnsOffEverywhere(
  computers: ReadonlyArray<TurnsComputer>,
  off: boolean,
  setOff: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly project: ProjectId | null; readonly off: boolean };
  }) => Promise<AtomCommandResult<unknown, unknown>>,
): Promise<ReadonlyArray<string>> {
  const outcomes = await Promise.all(
    computers
      .filter(({ state }) => state === "on" || state === "off")
      .map(async ({ environmentId, name }) => {
        const result = await setOff({ environmentId, input: { project: null, off } });
        return result._tag === "Success" ? [] : [name];
      }),
  );
  return outcomes.flat();
}
