import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ExecutionEnvironmentPlatformOs,
  ScopedThreadRef,
} from "@t3tools/contracts/environment";
import type { StorageEntry, StorageOverview } from "@t3tools/contracts/moorageStorage";
import type {
  AgentMemoryEnd,
  EndedTurn,
  TurnCommand,
  TurnsPage,
} from "@t3tools/contracts/moorageTurns";
import * as Atom from "effect/reactivity/Atom";
import { msg, type M } from "gt-i18n";

import { scopeThreadRef } from "../environment/scoped.ts";
import { formatCompactRelativeElapsed } from "../relativeTime.ts";
import { formatBuildBytes } from "./builds.ts";
import {
  describeStorageEntry,
  describeStorageFacts,
  describeStorageSize,
  storageReasons,
} from "./moorageStorage.ts";
import {
  describeAgentMemoryEnd,
  describeTurnEnd,
  describeTurnNeeds,
  describeTurnResult,
  describeTurnStall,
  describeTurnUse,
  describeTurnWait,
  describeTurnWaitShortly,
  endedProgram,
  formatTurnSeconds,
  formatTurnTime,
  turnPlaces,
} from "./moorageTurns.ts";

export type LineTone = "busy" | "waiting" | "good" | "bad" | "warning" | "quiet";

/** One line of a list on the Builds page, in words: every kind of app draws the same ones. */
export interface PageLine {
  readonly key: string;
  /** All it stands for. A line that was opened stays so when more join it. */
  readonly ids: ReadonlyArray<string>;
  readonly tone: LineTone;
  /** What the colour says. */
  readonly status: string;
  /** Its number in line. */
  readonly place: number | null;
  /** Leads the line where there is one, by its title. */
  readonly thread: ThreadId | null;
  /** Leads it otherwise, and stands in for a title nobody knows. */
  readonly name: string;
  /** Said quietly after the name, as where a command comes from. */
  readonly tag: string | null;
  readonly project: string | null;
  readonly program: string;
  /** How many runs it stands for. */
  readonly times: number;
  /** What it uses, why it waits, how it ended, or why it is worth keeping. */
  readonly fact: string;
  readonly started: string | null;
  /** How long, or how much. */
  readonly amount: string;
  /** Something to look at, in the fact or in the amount. */
  readonly alarm: "fact" | "amount" | null;
  /** For two short lines instead of columns: beside the name, and around the project and command. */
  readonly corner: string;
  readonly before: ReadonlyArray<string>;
  readonly after: ReadonlyArray<string>;
  /** Once it is open. */
  readonly command: string | null;
  readonly details: ReadonlyArray<string>;
  readonly runs: ReadonlyArray<{ readonly id: string; readonly text: string }>;
}

/** How many show before somebody asks for more. */
export const WAITING_SHOWN = 5;
export const ENDED_SHOWN = 20;
const NONE = "–";

type Origin = Pick<TurnCommand, "project" | "program" | "thread">;
/** `thread` is absent for people who may only look, and null where there is none. */
function describeOrigin({ project, program, thread }: Origin, withoutThread: string, resolve: M) {
  return thread === undefined || thread === null
    ? { thread: null, name: project, tag: thread === null ? withoutThread : null, project: null }
    : { thread, name: resolve(msg("a thread")), tag: null, project, program };
}

const NOTHING_MORE = {
  place: null,
  times: 1,
  started: null,
  alarm: null,
  before: [],
  after: [],
  command: null,
  runs: [],
} as const;

const ofAsked = (used: number | null, asks: number | null, resolve: M) =>
  asks === null
    ? formatBuildBytes(used ?? 0)
    : resolve(msg`${{ used: formatBuildBytes(used ?? 0) }} of ${{ asks: formatBuildBytes(asks) }}`);

const without = (parts: ReadonlyArray<string | null>) => parts.filter((part) => part !== null);

/** Those that make no progress first, and then as they started. */
export function runningLines(
  page: TurnsPage,
  nowSeconds: number,
  resolve: M,
): ReadonlyArray<PageLine> {
  const lines = page.commands.flatMap((command): ReadonlyArray<PageLine> => {
    if (command.started === null) return [];
    const stall = describeTurnStall(command, nowSeconds, resolve);
    const ran = formatTurnSeconds(nowSeconds - command.started);
    const amount =
      command.idle !== null
        ? resolve(msg`stuck ${{ time: formatTurnSeconds(nowSeconds - command.idle) }}`)
        : command.paused
          ? resolve(msg("paused"))
          : ran;
    const memory = ofAsked(command.used, command.asks, resolve);
    return [
      {
        ...NOTHING_MORE,
        ...describeOrigin(command, resolve(msg("Terminal")), resolve),
        key: command.id,
        ids: [command.id],
        tone: stall === null ? "busy" : "warning",
        status: stall === null ? resolve(msg("Running")) : amount,
        program: command.command ?? command.program,
        fact: memory,
        amount,
        alarm: stall === null ? null : "amount",
        corner: amount,
        before: [formatBuildBytes(command.used ?? 0)],
        command: command.command ?? null,
        details: without([
          stall,
          [
            resolve(msg`Kind: ${{ name: command.kind }}`),
            resolve(msg`started ${{ time: formatTurnTime(command.started, nowSeconds) }}`),
            resolve(msg`uses ${{ memory }}`),
            ...(stall === null ? [] : [resolve(msg`runs for ${{ time: ran }}`)]),
            resolve(
              msg({
                context: "a wait that is over",
              })`waited ${{ duration: formatTurnSeconds(command.started - command.asked) }}`,
            ),
          ].join(" · "),
          describeTurnNeeds(command, resolve),
        ]),
      },
    ];
  });
  const isStuck = ({ tone }: PageLine) => tone === "warning";
  return [...lines.filter(isStuck), ...lines.filter((line) => !isStuck(line))];
}

export const waitingLines = (
  page: TurnsPage,
  nowSeconds: number,
  resolve: M,
): ReadonlyArray<PageLine> =>
  page.commands
    .filter(({ started }) => started === null)
    .map((command, index) => {
      const why = describeTurnWaitShortly(command, resolve);
      const waited = formatTurnSeconds(nowSeconds - command.asked);
      return {
        ...NOTHING_MORE,
        ...describeOrigin(command, resolve(msg("Terminal")), resolve),
        key: command.id,
        ids: [command.id],
        tone: "waiting",
        status: resolve(msg("Waiting")),
        place: index + 1,
        program: command.command ?? command.program,
        fact: why,
        amount: waited,
        corner: waited,
        before: [why],
        command: command.command ?? null,
        details: without([
          describeTurnWait(index + 1, command.why, resolve),
          [
            resolve(msg`Kind: ${{ name: command.kind }}`),
            resolve(msg`asked ${{ time: formatTurnTime(command.asked, nowSeconds) }}`),
          ].join(" · "),
          describeTurnNeeds(command, resolve),
        ]),
      };
    });

export const looseLines = (
  page: TurnsPage,
  nowSeconds: number,
  resolve: M,
): ReadonlyArray<PageLine> =>
  page.loose.map((command) => {
    const ran = formatTurnSeconds(nowSeconds - command.started);
    const memory = formatBuildBytes(command.used);
    return {
      ...NOTHING_MORE,
      ...describeOrigin(command, resolve(msg("Unknown thread")), resolve),
      key: String(command.pid),
      ids: [String(command.pid)],
      tone: "quiet",
      status: resolve(msg("Not in line")),
      program: command.command ?? command.program,
      fact: memory,
      amount: ran,
      corner: ran,
      before: [memory],
      command: command.command ?? null,
      details: [resolve(msg`started ${{ time: formatTurnTime(command.started, nowSeconds) }}`)],
    };
  });

/** Ended on purpose, which is no reason for alarm. */
const DELIBERATE_ENDS: ReadonlyArray<string> = [
  "stopped",
  "removed",
  "gave-up",
  "ended-from-outside",
];
const isFine = ({ how, outOfMemory }: EndedTurn) => how === "ok" && !outOfMemory;
const isFailure = (command: EndedTurn) =>
  command.outOfMemory || (command.how !== "ok" && !DELIBERATE_ENDS.includes(command.how));

function endedLine(
  runs: readonly [EndedTurn, ...ReadonlyArray<EndedTurn>],
  key: string,
  nowSeconds: number,
  resolve: M,
): PageLine {
  const [newest] = runs;
  const isBad = isFailure(newest);
  const hasRun = !["removed", "not-started", "gave-up"].includes(newest.how);
  const startedAt = ({ ended, took }: EndedTurn) => formatTurnTime(ended - took, nowSeconds);
  const started = hasRun ? startedAt(newest) : NONE;
  const ran = hasRun ? formatTurnSeconds(newest.took) : NONE;
  const result = describeTurnResult(newest, resolve);
  const kind = resolve(msg`Kind: ${{ name: newest.kind }}`);
  return {
    ...NOTHING_MORE,
    ...describeOrigin(newest, resolve(msg("Terminal")), resolve),
    key,
    ids: runs.map(({ id }) => id),
    tone: isBad ? "bad" : newest.how === "ok" ? "good" : "quiet",
    status: result,
    program: newest.program,
    times: runs.length,
    fact: result,
    started,
    amount: ran,
    alarm: isBad ? "fact" : null,
    corner: hasRun ? started : formatTurnTime(newest.ended, nowSeconds),
    before: [result, ...(hasRun ? [ran] : [])],
    details:
      runs.length > 1
        ? [kind]
        : [
            describeTurnEnd(newest, resolve),
            [kind, ...describeTurnUse(newest, resolve)].join(" · "),
          ],
    runs:
      runs.length === 1
        ? []
        : runs.map((run) => ({
            id: run.id,
            text: [
              resolve(msg`started ${{ time: startedAt(run) }}`),
              resolve(msg`ran ${{ time: formatTurnSeconds(run.took) }}`),
              ...describeTurnUse(run, resolve),
            ].join(" · "),
          })),
  };
}

function memoryEndLine(
  end: AgentMemoryEnd,
  nowSeconds: number,
  resolve: M,
  os: ExecutionEnvironmentPlatformOs,
): PageLine {
  const id = `${end.ended} ${end.agent} ${end.thread ?? ""} ${end.program ?? ""}`;
  const at = formatTurnTime(end.ended, nowSeconds);
  const result = resolve(msg("Out of memory"));
  return {
    ...NOTHING_MORE,
    ...describeOrigin(
      {
        project: end.agent,
        program: "",
        ...(end.thread === undefined ? {} : { thread: end.thread }),
      },
      resolve(msg("Unknown thread")),
      resolve,
    ),
    key: id,
    ids: [id],
    tone: "bad",
    status: result,
    program: endedProgram(end),
    fact: result,
    // Nobody wrote down when it had started.
    started: NONE,
    amount: NONE,
    alarm: "fact",
    corner: at,
    before: [result],
    details: [describeAgentMemoryEnd(end, resolve, os), resolve(msg`ended ${{ time: at }}`)],
  };
}

/**
 * What ended, the newest first. Runs of the same command that worked are one line, but only up to a
 * failure of it, so that a line never hides on which side of one a run was.
 */
export function endedLines(
  { ended, memoryEnds }: TurnsPage,
  nowSeconds: number,
  resolve: M,
  os: ExecutionEnvironmentPlatformOs,
): ReadonlyArray<PageLine> {
  type Item =
    | { readonly at: number; readonly end: AgentMemoryEnd }
    | { readonly at: number; readonly runs: [EndedTurn, ...EndedTurn[]]; readonly key: string };
  const items: Item[] = memoryEnds.map((end) => ({ at: end.ended, end }));
  const together = new Map<string, EndedTurn[]>();
  const parts = new Map<string, number>();
  const events = [
    ...ended.map((command) => ({ at: command.ended, command })),
    ...memoryEnds.map((end) => ({ at: end.ended, end })),
  ].sort((left, right) => right.at - left.at);
  for (const event of events) {
    if ("end" in event) {
      // It doesn't tell which command of the thread it was, so it stands between all of them.
      const { thread } = event.end;
      if (thread === null) together.clear();
      for (const [of, [run]] of together) if (run?.thread === thread) together.delete(of);
      continue;
    }
    const { command } = event;
    const of = JSON.stringify([command.thread, command.project, command.kind, command.program]);
    const runs = together.get(of);
    if (isFine(command) && command.thread !== undefined && runs !== undefined) {
      runs.push(command);
      continue;
    }
    if (isFailure(command)) together.delete(of);
    // Without its thread nobody can say whether two runs belong together.
    if (!isFine(command) || command.thread === undefined) {
      items.push({ at: event.at, runs: [command], key: command.id });
      continue;
    }
    const part = (parts.get(of) ?? 0) + 1;
    parts.set(of, part);
    const own: [EndedTurn, ...EndedTurn[]] = [command];
    together.set(of, own);
    items.push({ at: event.at, runs: own, key: `${of} ${part}` });
  }
  return items
    .sort((left, right) => right.at - left.at)
    .map((item) =>
      "end" in item
        ? memoryEndLine(item.end, nowSeconds, resolve, os)
        : endedLine(item.runs, item.key, nowSeconds, resolve),
    );
}

export const isFailedLine = ({ tone }: PageLine) => tone === "bad";

export function storageLine(entry: StorageEntry, nowSeconds: number, resolve: M): PageLine {
  const { title, kind } = describeStorageEntry(entry, resolve);
  const reasons = storageReasons(entry, resolve);
  const isWarning = reasons.some((reason) => reason.isWarning);
  const why = reasons.map(({ text }) => text).join(" · ");
  const size = describeStorageSize(entry, resolve);
  const used =
    entry.lastUsed === null
      ? NONE
      : formatCompactRelativeElapsed(Math.max(0, nowSeconds - entry.lastUsed) * 1000, resolve);
  const isTitleOfThread = entry.thread?.title.trim() === title && entry.threadState !== "deleted";
  return {
    ...NOTHING_MORE,
    key: entry.id,
    ids: [entry.id],
    tone: isWarning ? "warning" : "quiet",
    status: isWarning ? resolve(msg("Worth a look first")) : "",
    thread: isTitleOfThread ? (entry.thread?.id ?? null) : null,
    name: title,
    tag: null,
    project: [entry.project, kind].find((name) => name && name !== title) ?? null,
    program: "",
    fact: why,
    started: used,
    amount: size,
    alarm: isWarning ? "fact" : null,
    corner: size,
    after: without([used, why === "" ? null : why]),
    command: entry.path ?? null,
    details: describeStorageFacts(entry, nowSeconds, resolve),
  };
}

/** Lines stay open by what they stand for, also while others come and go. */
export const isLineOpen = (open: ReadonlySet<string>, { ids }: PageLine) =>
  ids.some((id) => open.has(id));
export function toggleLine(open: ReadonlySet<string>, line: PageLine): ReadonlySet<string> {
  const next = new Set([...open].filter((id) => !line.ids.includes(id)));
  if (!isLineOpen(open, line)) for (const id of line.ids) next.add(id);
  return next;
}

export const titleOfLine = ({ thread, name }: PageLine, titles: ReadonlyMap<string, string>) =>
  (thread === null ? undefined : titles.get(thread)) ?? name;

/** The second of two short lines, part by part. The command stands before what the title implies. */
export const partsBelow = ({ before, project, program, times, after }: PageLine) => [
  ...new Set(
    without([
      ...before,
      program === "" ? null : times > 1 ? `${program} ×${times}` : program,
      project,
      ...after,
    ]),
  ),
];

/** Whether a line has all the words somebody looks for, in its title too. */
export function searchLines(
  lines: ReadonlyArray<PageLine>,
  query: string,
  titles: ReadonlyMap<string, string>,
): ReadonlyArray<PageLine> {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return lines;
  return lines.filter((line) => {
    const text = [
      line.name,
      line.thread === null ? "" : (titles.get(line.thread) ?? ""),
      line.tag ?? "",
      line.project ?? "",
      line.program,
      line.command ?? "",
      ...line.details,
    ]
      .join("\n")
      .toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** The limits that make commands wait, in one short line. */
export function describeLimitsInForce(page: TurnsPage, resolve: M): string {
  const [all] = turnPlaces(page, null);
  const { memoryLimit, agents } = page;
  return without([
    all === undefined
      ? null
      : resolve(msg`${{ used: all.used }} of ${{ count: page.total }} at once`),
    memoryLimit === undefined || memoryLimit === null
      ? null
      : resolve(msg`builds ${{ size: formatBuildBytes(memoryLimit) }}`),
    agents.memory === null
      ? null
      : resolve(msg`agents ${{ size: formatBuildBytes(agents.memory.all) }}`),
  ]).join(" · ");
}

export interface PartMark {
  /** What runs and what waits, as "12+20". */
  readonly count: string | null;
  readonly hasDot: boolean;
  /** Both in words. Null where there is nothing to say. */
  readonly label: string | null;
}

/** For the narrow control on phones. The numbers stand above the lists there. */
export const markedName = (name: string, { hasDot, label }: PartMark) => ({
  label: hasDot ? `${name} •` : name,
  accessibilityLabel: without([name, label]).join(", "),
});

/** When something ended last, by the clock of that computer. */
export const newestEnd = ({ ended, memoryEnds }: TurnsPage) =>
  Math.max(0, ended[0]?.ended ?? 0, memoryEnds[0]?.ended ?? 0);

export const isDiskFull = ({ free, total }: StorageOverview["disks"][number]) => free / total < 0.1;

/** Quiet signs on the names of the page's parts. `seenEnd` is what ended when somebody looked last. */
export function partMarks(
  page: TurnsPage | null,
  overview: StorageOverview | null,
  seenEnd: number | null,
  resolve: M,
): Readonly<Record<"now" | "ended" | "storage", PartMark>> {
  const running = page?.commands.filter(({ started }) => started !== null) ?? [];
  const waiting = (page?.commands.length ?? 0) - running.length;
  const isStuck = running.some(({ idle, paused }) => idle !== null || paused);
  const isOff = page?.status === "ok" && page.off;
  const hasFailed =
    page !== null &&
    seenEnd !== null &&
    (page.ended.some((command) => command.ended > seenEnd && isFailure(command)) ||
      page.memoryEnds.some(({ ended }) => ended > seenEnd));
  const isFull = overview?.disks.some(isDiskFull) === true;
  const hasProblem = overview !== null && overview.temporary.problem !== null;
  const mark = (count: string | null, ...labels: ReadonlyArray<string | null>): PartMark => {
    const said = without(labels);
    return { count, hasDot: false, label: said.length === 0 ? null : said.join(", ") };
  };
  const hasCount = running.length + waiting > 0;
  return {
    now: {
      ...mark(
        hasCount ? `${running.length}+${waiting}` : null,
        hasCount
          ? resolve(msg`${{ running: running.length }} running, ${{ waiting }} waiting`)
          : null,
        isStuck ? resolve(msg("something is stuck")) : null,
        isOff ? resolve(msg("taking turns is off")) : null,
      ),
      hasDot: isStuck || isOff,
    },
    ended: {
      ...mark(null, hasFailed ? resolve(msg("something failed since you looked")) : null),
      hasDot: hasFailed,
    },
    storage: {
      ...mark(
        null,
        isFull ? resolve(msg("a disk is almost full")) : null,
        hasProblem ? resolve(msg("the folder has a problem")) : null,
      ),
      hasDot: isFull || hasProblem,
    },
  };
}

/** Titles for lines whose thread leads, by its ID. */
export function createThreadTitlesAtom(
  shellAtom: (ref: ScopedThreadRef) => Atom.Atom<{ readonly title: string } | null>,
) {
  const titles = Atom.family((key: string) => {
    const [environmentId, ...threads] = JSON.parse(key) as [EnvironmentId, ...ThreadId[]];
    return Atom.make(
      (get): ReadonlyMap<string, string> =>
        new Map(
          threads.flatMap((id) => {
            const title = get(shellAtom(scopeThreadRef(environmentId, id)))?.title.trim();
            return title ? [[id, title] as const] : [];
          }),
        ),
    ).pipe(Atom.withLabel("moorage-lines-titles"));
  });
  return (environmentId: EnvironmentId, lines: ReadonlyArray<PageLine>) =>
    titles(
      JSON.stringify([
        environmentId,
        ...[...new Set(lines.flatMap(({ thread }) => thread ?? []))].sort(),
      ]),
    );
}

/** What somebody pressed once, and has to press again. */
export interface AskedTwice {
  readonly key: string;
  readonly at: number;
}
export const ASK_AGAIN_FOR_MS = 4_000;
const DOUBLE_CLICK_MS = 500;
/**
 * A button asks once in its place, for that very command and that very action: a line that moved up
 * under the pointer only asks as well. The second click of a double click means nothing.
 */
export function pressTwice(
  asked: AskedTwice | null,
  key: string,
  nowMs: number,
): "ask" | "wait" | "do" {
  if (asked?.key !== key || nowMs - asked.at > ASK_AGAIN_FOR_MS) return "ask";
  return nowMs - asked.at < DOUBLE_CLICK_MS ? "wait" : "do";
}
/** Different once a command that waited has started. */
export const stopKey = ({ ids, place }: PageLine) => `${ids[0] ?? ""} ${place === null}`;
