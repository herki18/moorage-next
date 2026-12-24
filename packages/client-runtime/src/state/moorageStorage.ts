import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type StorageAnswer,
  type StorageDisk,
  type StorageEntry,
  StorageError,
  type StorageOverview,
  type StorageRefusal,
  type StorageRemovePart,
} from "@t3tools/contracts/moorageStorage";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, type M } from "gt-i18n";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import type * as EnvironmentRegistry from "../connection/registry.ts";
import { formatCompactRelativeElapsed } from "../relativeTime.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import { formatBuildBytes } from "./builds.ts";
import {
  type AtomCommandResult,
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "./runtime.ts";

const isStorageError = Schema.is(StorageError);
const isEnvironmentAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const isEnvironmentRpcUnavailableError = Schema.is(EnvironmentRpcUnavailableError);

interface Storage {
  readonly overview: StorageOverview;
  readonly entries: ReadonlyMap<string, StorageEntry>;
}

export type StorageView =
  | { readonly state: "loading" | "offline" | "needs-update" }
  | {
      readonly state: "ok";
      readonly overview: StorageOverview;
      readonly entries: ReadonlyArray<StorageEntry>;
    };

/** Those that take the most room first. What isn't measured yet comes last. */
const bySize = (left: StorageEntry, right: StorageEntry) =>
  (right.measured?.bytes ?? -1) - (left.measured?.bytes ?? -1) ||
  (right.lastUsed ?? 0) - (left.lastUsed ?? 0);

export function createStorageEnvironmentAtoms<R, ER>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>,
) {
  const page = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:moorage-storage:page",
    tag: WS_METHODS.moorageStoragePage,
    idleTtlMs: 0,
    transform: (updates) =>
      updates.pipe(
        Stream.scan(
          () => null as Storage | null,
          (current, update): Storage | null => {
            const overview = update.overview ?? current?.overview;
            if (overview === undefined) return current;
            const entries = new Map(current?.entries);
            for (const id of update.gone) entries.delete(id);
            for (const entry of update.entries) entries.set(entry.id, entry);
            return { overview, entries };
          },
        ),
        Stream.filter((current): current is Storage => current !== null),
      ),
  });
  const brief = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:moorage-storage:brief",
    tag: WS_METHODS.moorageStoragePage,
    idleTtlMs: 0,
  });
  return {
    /** Only the disks and the folder, for which nothing is measured. Null where that isn't known. */
    brief: Atom.family((environmentId: EnvironmentId) =>
      Atom.make((get): StorageOverview | null => {
        const presentation = get(presentationsAtom).get(environmentId);
        const isThere =
          presentation?.connection.phase === "connected" &&
          presentation.serverConfig?.environment.capabilities.moorageStorage === true;
        if (!isThere) return null;
        const update = AsyncResult.getOrElse(
          get(brief({ environmentId, input: { isBrief: true } })),
          () => null,
        );
        return update?.overview ?? null;
      }).pipe(Atom.withLabel(`moorage-storage-brief:${environmentId}`)),
    ),
    view: Atom.family((environmentId: EnvironmentId) =>
      Atom.make((get): StorageView => {
        const presentation = get(presentationsAtom).get(environmentId);
        if (presentation?.connection.phase !== "connected") return { state: "offline" };
        if (presentation.serverConfig === null) return { state: "loading" };
        if (presentation.serverConfig.environment.capabilities.moorageStorage !== true)
          return { state: "needs-update" };
        const current = AsyncResult.getOrElse(
          get(page({ environmentId, input: {} })),
          (): Storage | null => null,
        );
        if (current === null) return { state: "loading" };
        return {
          state: "ok",
          overview: current.overview,
          entries: [...current.entries.values()].sort(bySize),
        };
      }).pipe(Atom.withLabel(`moorage-storage-view:${environmentId}`)),
    ),
    ask: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-storage:ask",
      tag: WS_METHODS.moorageStorageAsk,
    }),
    remove: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-storage:remove",
      tag: WS_METHODS.moorageStorageRemove,
    }),
    setFolder: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-storage:set-folder",
      tag: WS_METHODS.moorageStorageSetFolder,
    }),
  };
}

export const STORAGE_FILTERS = [
  { value: "all", label: msg("All") },
  { value: "done", label: msg({ context: "folders nobody works in any more" })`Finished` },
  { value: "temporary", label: msg({ context: "folders with temporary files" })`Temporary` },
] as const;
export type StorageFilter = (typeof STORAGE_FILTERS)[number]["value"];

/** Worktrees nobody works in, with nothing in them that is only there. */
const isDone = ({ kind, isInUse, isProject, measured, threadState }: StorageEntry) =>
  kind === "worktree" &&
  !isProject &&
  !isInUse &&
  threadState !== "open" &&
  measured?.uncommitted === 0 &&
  measured.ignored === 0 &&
  measured.unfinished === null;

export const filterStorage = (entries: ReadonlyArray<StorageEntry>, filter: StorageFilter) =>
  filter === "all"
    ? entries
    : entries.filter((entry) => (filter === "done" ? isDone(entry) : entry.kind === filter));

/** What a filter shows, how far the measuring is, and how much room it comes to. */
export function describeStorageFilter(
  entries: ReadonlyArray<StorageEntry>,
  filter: StorageFilter,
  resolve: M,
): { readonly meaning: string | null; readonly sum: string } {
  const total = entries.length;
  const count = entries.filter((one) => one.measured !== null || one.couldNotMeasure).length;
  const size = formatBuildBytes(storageTotal(filterStorage(entries, filter)));
  const sum = resolve(msg`Total ${{ size }}`);
  return {
    meaning:
      filter === "done"
        ? resolve(
            msg(
              "Worktrees nobody works in, where every file is committed and nothing in Git is half done.",
            ),
          )
        : null,
    // Before every folder is measured, the sum and the finished ones are only a part.
    sum:
      count === total
        ? sum
        : `${resolve(
            filter === "done"
              ? msg`${{ count }} of ${{ total }} measured, so more may come`
              : msg`${{ count }} of ${{ total }} measured`,
          )} · ${sum}`,
  };
}

/** How many more are drawn each time somebody asks for more. */
export const STORAGE_SHOWN = 30;

/** What the same contents take in several folders is counted once at most. */
const storageTotal = (entries: ReadonlyArray<StorageEntry>) =>
  entries.reduce((sum, { measured }) => sum + (measured ? measured.bytes - measured.shared : 0), 0);

const kindLabel = ({ kind, projectId }: StorageEntry, resolve: M): string => {
  switch (kind) {
    case "clone":
      return resolve(msg("Clone"));
    case "worktree":
      return resolve(msg("Worktree"));
    case "temporary":
      return resolve(msg("Temporary files"));
    case "builds":
      return resolve(msg("Builds of several projects"));
    case "folder":
      return projectId === null
        ? resolve(msg("A folder Moorage Next doesn't know"))
        : resolve(msg("Folder of a thread"));
  }
};

/** What a person knows it by, and then what it is. */
export function describeStorageEntry(entry: StorageEntry, resolve: M) {
  const kind = kindLabel(entry, resolve);
  const folder = entry.path?.split(/[\\/]/).findLast(Boolean);
  const isShared = entry.kind === "temporary" && entry.threadState === null;
  const title =
    entry.thread?.title.trim() ||
    (isShared ? resolve(msg("Shared by several agents")) : undefined) ||
    (entry.kind === "builds" ? kind : undefined) ||
    (entry.kind === "clone" ? folder : (entry.branch ?? folder)) ||
    entry.project ||
    kind;
  return { title, kind };
}

export function describeStorageSize(
  { couldNotMeasure, measured, now }: StorageEntry,
  resolve: M,
): string {
  if (couldNotMeasure) return resolve(msg("Couldn't measure"));
  if (measured === null)
    return now === "measuring"
      ? resolve(msg("Measuring…"))
      : resolve(msg({ context: "the size of a folder, not measured yet" })`not yet`);
  const size = formatBuildBytes(measured.bytes);
  return measured.isUpTo ? resolve(msg`up to ${{ size }}`) : size;
}

export interface StorageReason {
  readonly text: string;
  /** Something would be lost, and not only be in the way. */
  readonly isWarning: boolean;
}

/** What speaks against removing it, the worst first. */
export function storageReasons(entry: StorageEntry, resolve: M): ReadonlyArray<StorageReason> {
  const { measured } = entry;
  const reasons: StorageReason[] = [];
  const add = (text: string, isWarning = false) => reasons.push({ text, isWarning });
  if (entry.now === "removing") add(resolve(msg("Being removed…")), true);
  if (entry.isInUse) add(resolve(msg("In use now")), true);
  if (measured !== null) {
    if ((measured.uncommitted ?? 0) > 0)
      add(resolve(msg`Files not committed: ${{ count: measured.uncommitted }}`), true);
    if (measured.unfinished === "half-done")
      add(resolve(msg("A merge, rebase or search in Git is half done")), true);
    if (measured.unfinished === "no-branch") add(resolve(msg("Has commits on no branch")), true);
    if (measured.unfinished === "hidden")
      add(resolve(msg("Has changes that Git was told not to show")), true);
    if (measured.unfinished === "repository")
      add(resolve(msg("Has a repository among its builds")), true);
    if (measured.unfinished === "unclear") add(resolve(msg("Git couldn't look at it")), true);
    // Those of a worktree stay in its clone.
    if ((measured.unpushed ?? 0) > 0)
      add(
        resolve(msg`Commits not pushed: ${{ count: measured.unpushed }}`),
        entry.kind === "clone",
      );
  }
  if (entry.stays === "repository")
    add(resolve(msg("Has a repository inside, so it isn't cleared by itself")), true);
  if (entry.stays === "read-only")
    add(resolve(msg("Has a write-protected folder inside, so it isn't cleared by itself")), true);
  if (entry.isProject) add(resolve(msg("Used as a project")));
  if (entry.worktrees > 0)
    add(resolve(msg`Worktrees that belong to it: ${{ count: entry.worktrees }}`));
  if (entry.threadState === "open") add(resolve(msg("Thread is open")));
  if ((measured?.ignored ?? 0) > 0)
    add(resolve(msg`Not in Git: ${{ count: measured?.ignored ?? 0 }}`));
  return reasons;
}

/** The rest that is known about it, for once it is open. */
export function describeStorageFacts(
  entry: StorageEntry,
  nowSeconds: number,
  resolve: M,
): ReadonlyArray<string> {
  const { measured } = entry;
  const { title, kind } = describeStorageEntry(entry, resolve);
  const ago = (at: number) =>
    formatCompactRelativeElapsed(Math.max(0, nowSeconds - at) * 1000, resolve);
  const threadTitle = entry.thread?.title.trim();
  return [
    storageReasons(entry, resolve).map(({ text }) => text),
    [
      ...(kind === title ? [] : [kind]),
      ...(entry.branch ? [resolve(msg`Branch: ${{ name: entry.branch }}`)] : []),
      ...(threadTitle && threadTitle !== title
        ? [resolve(msg`Thread: ${{ name: threadTitle }}`)]
        : []),
      ...(entry.threadState === "finished" ? [resolve(msg("Thread is finished"))] : []),
      ...(entry.threadState === "deleted" ? [resolve(msg("Thread was deleted"))] : []),
    ],
    measured === null
      ? entry.couldNotMeasure || entry.now === "measuring"
        ? []
        : [resolve(msg("Not measured yet"))]
      : [
          ...(measured.builds > 0 && entry.kind !== "builds"
            ? [resolve(msg`Builds: ${{ size: formatBuildBytes(measured.builds) }}`)]
            : []),
          ...(measured.shared >= 1e8
            ? [
                resolve(
                  msg`Shared with other folders: ${{ size: formatBuildBytes(measured.shared) }}`,
                ),
              ]
            : []),
          resolve(msg`Measured: ${{ time: ago(measured.at) }}`),
        ],
  ]
    .filter((parts) => parts.length > 0)
    .map((parts) => parts.join(" · "));
}

/** The bar beside it is filled by what is used. */
export const describeStorageDisk = (disk: StorageDisk, resolve: M) =>
  resolve(
    msg`${{ used: formatBuildBytes(disk.total - disk.free) }} used · ${{ free: formatBuildBytes(disk.free) }} free`,
  );

/** Where folders are that a removal left with another name. */
export const describeStorageAsides = ({ aside, damagedNotes }: StorageOverview, resolve: M) => [
  ...aside.map(({ folder, now, isPartlyDeleted }) =>
    resolve(
      isPartlyDeleted
        ? msg`Part of a folder you removed could not be deleted. The rest is here: ${{ now }}. Moorage Next tries again each time it starts.`
        : msg`Something else took the place of ${{ folder }} while it was being removed. Nothing in it was deleted, and it is here now: ${{ now }}. It gets its name back once that place is free.`,
    ),
  ),
  ...damagedNotes.map((file) =>
    resolve(
      msg`A note about a folder that was being removed can't be read: ${{ file }}. If a folder is missing, look beside its place for one with .removing- at the end. Delete the note once all is well.`,
    ),
  ),
];

/** Null when temporary files go where they should. */
export function describeTemporaryProblem(
  { temporary: { problem } }: StorageOverview,
  resolve: M,
): string | null {
  switch (problem) {
    case null:
      return null;
    case "too-long":
      return resolve(
        msg(
          "The path of this folder is too long for temporary files: some programs, such as Chrome, would not start. Choose one with a shorter path. Until then agents keep the computer's usual folder for them, which can be in memory.",
        ),
      );
    case "in-memory":
      return resolve(
        msg(
          "This folder is kept in memory. Choose one on a disk. Until then agents keep the computer's usual folder for temporary files.",
        ),
      );
    case "not-there":
      return resolve(
        msg(
          "This folder isn't there now. Is its disk connected? Until then agents keep the computer's usual folder for temporary files, which can be in memory.",
        ),
      );
    case "not-writable":
      return resolve(
        msg(
          "Temporary files can't be put into this folder. Choose another one. Until then agents keep the computer's usual folder for them, which can be in memory.",
        ),
      );
  }
}

function describeRefusal({ reason, count, names }: StorageRefusal, resolve: M): string {
  const some = (names ?? []).join(", ");
  switch (reason) {
    case "switched-off":
      return resolve(msg("Removing is switched off in this version."));
    case "gone":
      return resolve(msg("It isn't there any more."));
    case "program":
      return resolve(msg`A program is using it: ${{ names: some }}. End it first.`);
    case "agent":
      return resolve(
        msg("An agent is working there, or waits for your next message. Stop its session first."),
      );
    case "terminal":
      return resolve(msg("A terminal is open there. Close it first."));
    case "project":
      return resolve(msg("It is a project here. Remove the project from Moorage Next first."));
    case "worktrees":
      return resolve(
        msg`Other folders need it, such as worktrees made from it: ${{ count: count ?? 1 }}. This also counts those on a disk that isn't connected.`,
      );
    case "commits":
      return resolve(
        msg("It holds commits that are nowhere else. Push them, or give them a branch, first."),
      );
    case "stash":
      return resolve(
        msg("It holds changes that were put aside with git stash. Use or drop them first."),
      );
    case "half-done":
      return resolve(
        msg("A merge, rebase or search in Git is half done there. Finish or cancel it first."),
      );
    case "submodule":
      return resolve(msg("A submodule in it holds work that is nowhere else."));
    case "repository-inside":
      return resolve(
        some === ""
          ? msg("It has another Git repository inside, which would be lost.")
          : msg`It has repositories or worktrees inside: ${{ names: some }}. Remove these first, each on its own.`,
      );
    case "read-only":
      return resolve(
        msg`It has write-protected folders inside, so it can't be removed whole: ${{ names: some }}`,
      );
    case "several-repositories":
      return resolve(
        msg("It is part of a folder with several repositories. Remove it with its thread."),
      );
    case "link":
      return resolve(msg("There is a link in its place, which leads somewhere else."));
    case "locked":
      return resolve(msg("Somebody locked this worktree in Git. Unlock it first."));
    case "not-ignored":
      return resolve(msg("Its builds are part of the code in Git, so they stay."));
    case "nothing":
      return resolve(msg("There are no builds in it that are known to be made again."));
    case "not-known":
      return resolve(msg("Moorage Next doesn't know this folder well enough to remove it."));
    case "unclear":
      return resolve(
        msg("Not everything in it could be looked at, so it stays. Look at it yourself."),
      );
  }
}

const listBuilds = ({ loses: { builds } }: StorageAnswer) =>
  builds.map(({ folder, bytes }) => `${folder} (${formatBuildBytes(bytes)})`).join(", ");

const listed = (names: ReadonlyArray<string>, count: number) =>
  `${names.join(", ")}${count > names.length ? ` … (${count})` : ""}`;

export interface StorageQuestion {
  readonly title: string;
  readonly lines: ReadonlyArray<string>;
  /** Null when there is nothing to agree to. */
  readonly confirm: string | null;
}

/** What a person has to know before something goes. */
export function askAboutStorage(
  entry: StorageEntry,
  part: StorageRemovePart,
  answer: StorageAnswer,
  resolve: M,
): StorageQuestion {
  const { loses, refusals } = answer;
  const { title: name } = describeStorageEntry(entry, resolve);
  if (refusals.length > 0) {
    return {
      title: resolve(msg`${{ name }} can't be removed now`),
      lines: refusals.map((refusal) => describeRefusal(refusal, resolve)),
      confirm: null,
    };
  }
  if (part === "builds") {
    return {
      title: resolve(msg`Remove the builds in ${{ name }}?`),
      lines: [
        resolve(msg`Goes: ${{ names: listBuilds(answer) }}`),
        resolve(msg("The code stays. The next build makes them again, and takes longer once.")),
      ],
      confirm: resolve(msg("Remove builds")),
    };
  }
  const lines = [
    ...(loses.uncommittedCount === 0
      ? []
      : [
          resolve(
            msg`Lost for good, because it was never committed: ${{ names: listed(loses.uncommitted, loses.uncommittedCount) }}`,
          ),
        ]),
    ...(loses.ignoredCount === 0
      ? []
      : [
          resolve(
            msg`Goes too, and Git doesn't know it: ${{ names: listed(loses.ignored, loses.ignoredCount) }}`,
          ),
        ]),
    ...(loses.commitsCount === 0
      ? []
      : [
          resolve(
            msg`Older versions of commits, only kept here: ${{ names: listed(loses.commits, loses.commitsCount) }}`,
          ),
        ]),
    ...(loses.tagsCount === 0
      ? []
      : [
          resolve(
            msg`Tags that aren't on the server, or couldn't be compared with it: ${{ names: listed(loses.tags, loses.tagsCount) }}`,
          ),
        ]),
    ...(loses.gitFiles.length === 0
      ? []
      : [
          resolve(
            msg`Goes too: what somebody added to Git's own folder: ${{ names: loses.gitFiles.join(", ") }}`,
          ),
        ]),
    ...(answer.mayLend
      ? [
          resolve(
            msg(
              "This clone is set up to share its contents. Clones made from it with --shared or --reference would break.",
            ),
          ),
        ]
      : []),
    ...(entry.kind === "temporary"
      ? [resolve(msg`Files that go for good: ${{ count: loses.files }}`)]
      : []),
    ...(loses.builds.length === 0
      ? []
      : [resolve(msg`Its builds go with it: ${{ names: listBuilds(answer) }}`)]),
    ...(answer.keptCommits === 0
      ? []
      : [
          resolve(
            msg`Commits that aren't pushed stay on their branch, in the clone: ${{ count: answer.keptCommits }}`,
          ),
        ]),
    ...(answer.hasOpenThread
      ? [
          entry.kind === "worktree"
            ? resolve(
                msg("Its thread is still open. If you go on with it, the worktree is made again."),
              )
            : resolve(msg("Its thread is still open.")),
        ]
      : []),
    ...(entry.kind === "clone"
      ? [
          resolve(
            msg(
              "Every commit in use was pushed at some time. If a branch was deleted on the server since, its commits may be only here.",
            ),
          ),
        ]
      : []),
  ];
  return {
    title: resolve(msg`Remove ${{ name }}?`),
    lines: [...(entry.path === undefined ? [] : [entry.path]), ...lines],
    confirm: resolve(msg("Remove")),
  };
}

function formatStorageError(error: unknown, resolve: M): string {
  if (isStorageError(error)) {
    switch (error.reason) {
      case "refused":
        return (error.refusals ?? [{ reason: "unclear" as const }])
          .map((refusal) => describeRefusal(refusal, resolve))
          .join(" ");
      case "changed":
        return resolve(msg("It changed since you were asked, so it was left alone. Look again."));
      case "failed":
        return resolve(msg("That didn't work on this computer. Look at the folder yourself."));
      case "not-absolute":
        return resolve(msg("Give the full path of a folder, such as /data/moorage or ~/moorage."));
      case "whole-disk":
        return resolve(msg("Choose a folder, not a whole disk."));
      case "in-repository":
        return resolve(msg("This folder is inside a Git repository. Choose one outside."));
      case "in-memory":
        return resolve(msg("This folder is kept in memory. Choose one on a disk."));
      case "not-writable":
        return resolve(msg("This folder can't be made or written to. Choose another one."));
      case "locked-setting":
        return resolve(msg("Your organization set this folder."));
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
export const storageFailureText = (result: AtomCommandResult<unknown, unknown>, resolve: M) =>
  result._tag === "Success" || isAtomCommandInterrupted(result)
    ? null
    : formatStorageError(squashAtomCommandFailure(result), resolve);

export const TEMPORARY_DAYS: ReadonlyArray<number | null> = [1, 3, 7, 14, 30, null];

export const describeTemporaryDays = (days: number | null, resolve: M) =>
  days === null
    ? resolve(msg("Never"))
    : days === 1
      ? resolve(msg("After 1 day"))
      : resolve(msg`After ${{ days }} days`);

/** What both kinds of app say about the settings here. */
export const STORAGE_COPY = {
  settings: msg("Folder and settings"),
  folder: msg("Folder for agents' files"),
  disks: msg("Disks"),
  holdsFolder: msg("holds the folder for agents' files"),
  folderHint: msg(
    "New clones, worktrees and temporary files go here, unless you chose another place for them in Settings. What exists stays where it is.",
  ),
  folderDefault: msg("Nobody chose one, so it is the data folder of Moorage Next."),
  temporary: msg("Clear temporary files of finished threads"),
  temporaryHint: msg(
    "Files of open threads stay, and so do repositories and everything a program uses.",
  ),
  rust: msg("Rust builds in their worktree"),
  rustProjects: msg("Choose for each project"),
  rustHint: msg(
    "This computer sends all Rust builds to one folder, where projects wait for each other and overwrite each other's files. On keeps them beside their code, so they go with the worktree. The first build in each worktree takes longer. Off does as the computer says.",
  ),
  incremental: msg("Faster repeated Rust builds"),
  incrementalHint: msg(
    "Rust keeps extra files for this, often half of a build's size. Off saves the room.",
  ),
  offline: msg("This computer is offline. Its folders show again once it is connected."),
  "needs-update": msg("Moorage Next on this computer needs an update to show its folders."),
  nothing: msg("Nothing here."),
  searching: msg("Looking for folders…"),
  viewer: msg("You can look, but not change anything on this computer."),
  notRemoved: msg("Could not remove it"),
  notSaved: msg("Could not change the folder"),
} as const;
