// oxlint-disable-next-line effecttsgo/node-builtin-import -- a synchronous digest of a small file.
import * as NodeCrypto from "node:crypto";

import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { repositoryGroupingKeyOf } from "@t3tools/contracts/environment";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import {
  type ProjectTurnLimits,
  type TurnLimits,
  type TurnsPage,
  type TurnsSetLimitInput,
  TurnsControlError,
} from "@t3tools/contracts/moorageTurns";
import type { ServerSettings as ServerSettingsData } from "@t3tools/contracts/settings";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as ProjectEnrichmentService from "../../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import { forkParked } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { LimitsFile, type LimitsRead, mainFolder, readLimits } from "./turnFiles.ts";

const encodeLimitsFile = Schema.encodeEffect(Schema.fromJsonString(LimitsFile));

/** Projects that share a repository, as clones of it do, and those within them. */
export interface ProjectGroup {
  readonly ids: ReadonlyArray<ProjectId>;
  readonly name: string;
  readonly submodules: ReadonlyArray<string>;
  readonly folders: ReadonlyArray<string>;
  readonly isArchived: boolean;
}

const UNSET: TurnLimits = { total: null, kinds: {}, folders: [] };
/** A server that doesn't know the memory limit would drop it, so it must take the file for newer. */
const versionOf = (memory: number | null) => (memory === null ? 1 : 2);
const NEWEST_VERSION = 2;
const NO_OWN_LIMITS: ProjectTurnLimits = { off: false, total: null, kinds: {} };
export const isEmpty = ({ off, total, kinds }: ProjectTurnLimits) =>
  !off && total === null && Object.keys(kinds).length === 0;

const failed = (cause: unknown) => new TurnsControlError({ reason: "failed", cause });

const plain = ({ off, total, kinds }: ProjectTurnLimits) => ({
  off,
  total,
  kinds: Object.entries(kinds).toSorted(([left], [right]) => (left < right ? -1 : 1)),
});
const isSame = (left: ProjectTurnLimits | undefined, right: ProjectTurnLimits | undefined) =>
  JSON.stringify(left && plain(left)) === JSON.stringify(right && plain(right));

/** One that doesn't fit the limits beside it means that somebody changed them since. */
const sealOf = (file: LimitsFile) =>
  NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        plain({ ...file, off: false }),
        file.projects.map((own) => [own.folders, plain(own)]),
        ...((file.memory ?? null) === null ? [] : [file.memory]),
      ]),
    )
    .digest("hex")
    .slice(0, 16);

/**
 * The limits of heavy commands. The settings of this server are the authority, and `turn` goes by
 * the file written here. There is one such file per computer, but there can be several servers.
 * What somebody writes into that file by hand becomes the setting.
 */
export const make = Effect.fn("turnLimits.make")(function* (input: {
  readonly folder: string;
  /** The folder is a private one, not that of the computer. */
  readonly isPrivate: boolean;
  readonly onWritten: Effect.Effect<unknown>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = yield* ServerSettings.ServerSettingsService;
  const projects = yield* ProjectService.ProjectService;
  const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
  const { stateDir, isPackagedDesktop } = yield* ServerConfig.ServerConfig;
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const changing = yield* Semaphore.make(1);
  const limitsFile = path.join(input.folder, "settings.json");
  /** One started from source or by a test must never take the file of the installed one. */
  const mayKeepLimits =
    input.isPrivate || (yield* HostProcess.IsExecutable) || isPackagedDesktop === true;
  const isLocked = isManagedSettingPath(settings.managedPolicy, "turnLimits");

  const identityOf = Effect.fnUntraced(function* (folder: string) {
    const known = yield* enrichment.peek(folder);
    return known.repositoryIdentity !== null || known.repositoryIdentityResolved
      ? known.repositoryIdentity
      : yield* enrichment.readRepositoryIdentity(folder);
  });

  const readGroups = Effect.fn("turnLimits.readGroups")(function* () {
    const shells = yield* projects.listShells();
    const found = yield* Effect.forEach(
      shells,
      (shell) =>
        Effect.gen(function* () {
          const { folder, isSubmodule } = yield* mainFolder(shell.workspaceRoot);
          // Of the folder `turn` goes by: a submodule has an address of its own, but no line.
          const identity = yield* identityOf(folder);
          const key = identity === null ? folder : repositoryGroupingKeyOf(identity).toLowerCase();
          const isArchived = (shell.archivedAt ?? null) !== null;
          return { key, folder, isSubmodule, isArchived, id: shell.id, name: shell.title };
        }),
      { concurrency: 4 },
    );
    return [...Map.groupBy(found, ({ key }) => key).values()].map((members): ProjectGroup => {
      const same = members.toSorted(
        (left, right) => Number(left.isArchived) - Number(right.isArchived),
      );
      const shown = same.filter(({ isArchived }) => !isArchived);
      const namesOf = (isSubmodule: boolean) => [
        ...new Set(shown.filter((one) => one.isSubmodule === isSubmodule).map(({ name }) => name)),
      ];
      return {
        ids: same.map(({ id }) => id),
        name: namesOf(false).join(" / ") || path.basename(same[0]?.folder ?? ""),
        submodules: namesOf(true),
        folders: [...new Set(same.map(({ folder }) => folder))].toSorted(),
        isArchived: shown.length === 0,
      };
    });
  }, Effect.provideContext(context));

  let known:
    | { readonly revision: number; readonly groups: ReadonlyArray<ProjectGroup> }
    | undefined;
  const groups = Effect.gen(function* () {
    const revision = yield* projects.topologyRevision;
    if (known?.revision !== revision) known = { revision, groups: yield* readGroups() };
    return known.groups;
  });

  const readFile = readLimits(limitsFile).pipe(Effect.provideContext(context));

  /** Why an edited file can't become the settings, which have one set of limits for a project. */
  const misfit = Effect.fnUntraced(function* (file: LimitsFile) {
    const entries = file.projects.filter((own) => !isEmpty(own));
    // Usual, and then no project has to be looked at.
    if (isLocked || entries.length === 0 || file.seal === sealOf(file)) return null;
    const all = yield* groups;
    const groupOf = (folder: string) =>
      all.find(({ folders }) => folders.includes(folder)) ?? folder;
    const isSharedLimit = (own: ProjectTurnLimits) =>
      own.total !== null || Object.keys(own.kinds).length > 0;
    if (entries.some((own) => isSharedLimit(own) && new Set(own.folders.map(groupOf)).size > 1)) {
      return "shared-limit" as const;
    }
    const differs = all.some(({ folders }) => {
      const [first, ...others] = entries.filter((own) =>
        own.folders.some((folder) => folders.includes(folder)),
      );
      return others.some((own) => !isSame(own, first));
    });
    return differs ? ("clones-differ" as const) : null;
  });

  const keptBy: (
    read: LimitsRead,
  ) => Effect.Effect<TurnsPage["limitsKeptBy"], ProjectService.ProjectOperationError> =
    Effect.fnUntraced(function* ({ limits, isDamaged }) {
      if (!mayKeepLimits) return "installed-server";
      const { writtenBy } = limits;
      if (writtenBy !== undefined && writtenBy !== stateDir) {
        const isThere = yield* fileSystem.exists(writtenBy).pipe(Effect.orElseSucceed(() => true));
        if (isThere) return "other-server";
      }
      if (isDamaged) return "damaged";
      return limits.version > NEWEST_VERSION ? "newer" : yield* misfit(limits);
    });

  /** What `turn` needs to know a project by. A limit must not fail for want of it. */
  const readKnown = projects.listShells().pipe(
    Effect.flatMap((shells) =>
      Effect.forEach(
        shells,
        ({ id, workspaceRoot }) =>
          mainFolder(workspaceRoot).pipe(Effect.map(({ folder }) => [id, folder] as const)),
        { concurrency: 4 },
      ),
    ),
    Effect.map((found): NonNullable<LimitsFile["known"]> =>
      Object.fromEntries(found.toSorted(([left], [right]) => (left < right ? -1 : 1))),
    ),
    Effect.provideContext(context),
  );

  const setOwn = (id: ProjectId, own: ProjectTurnLimits | undefined) =>
    settings.updateProjectSettingsOverrides(
      id,
      (current) => {
        const { turnLimits: _old, ...others } = current ?? {};
        return own === undefined ? others : { ...others, turnLimits: own };
      },
      { turnLimits: own ?? NO_OWN_LIMITS },
    );

  const ownOf = (
    {
      projectSettingsOverrides,
    }: { readonly projectSettingsOverrides: ServerSettingsData["projectSettingsOverrides"] },
    group: ProjectGroup,
  ) =>
    group.ids
      .map((id) => projectSettingsOverrides[id]?.turnLimits)
      .find((own) => own !== undefined);

  /**
   * Takes over what the file says. `isWhole`: it was edited, so what it no longer says is gone too.
   * Otherwise the settings held nothing, and whatever a project still has there stays.
   */
  const adopt = Effect.fnUntraced(function* (file: LimitsFile, isWhole: boolean) {
    const all = yield* groups;
    const current = yield* settings.getSettings;
    const isKnown = (folder: string) => all.some(({ folders }) => folders.includes(folder));
    for (const group of all) {
      const entry = file.projects.find(
        (own) => !isEmpty(own) && own.folders.some((folder) => group.folders.includes(folder)),
      );
      const own = entry && { off: entry.off, total: entry.total, kinds: entry.kinds };
      const present = ownOf(current, group);
      if (isSame(present, own) || (!isWhole && (present !== undefined || own === undefined)))
        continue;
      yield* Effect.forEach(group.ids, (id) => setOwn(id, own));
    }
    const folders = file.projects
      .map((own) => ({ ...own, folders: own.folders.filter((folder) => !isKnown(folder)) }))
      .filter((own) => own.folders.length > 0 && !isEmpty(own));
    yield* settings.updateSettings({
      turnLimits: { total: file.total, kinds: file.kinds, memory: file.memory ?? null, folders },
    });
  });

  /** So that limits outlive the project they were set on, and follow one that is added. */
  const spread = Effect.fnUntraced(function* () {
    const current = yield* settings.getSettings;
    const loose = current.turnLimits?.folders ?? [];
    const hasOwn = Object.values(current.projectSettingsOverrides).some(
      ({ turnLimits }) => turnLimits !== undefined,
    );
    // Usual, and then no project has to be looked at.
    if (!hasOwn && loose.length === 0) return [];
    const all = yield* groups;
    const isKnown = (folder: string) => all.some(({ folders }) => folders.includes(folder));
    const limited = yield* Effect.forEach(all, (group) =>
      Effect.gen(function* () {
        const entry = loose.find((own) => own.folders.some((one) => group.folders.includes(one)));
        const own =
          ownOf(current, group) ??
          (entry && { off: entry.off, total: entry.total, kinds: entry.kinds });
        if (own === undefined) return [];
        yield* Effect.forEach(
          group.ids.filter((id) => current.projectSettingsOverrides[id]?.turnLimits === undefined),
          (id) => setOwn(id, own),
        );
        return [{ folders: group.folders, ...own }];
      }),
    );
    if (current.turnLimits !== null && loose.some(({ folders }) => folders.some(isKnown))) {
      const folders = loose
        .map((own) => ({ ...own, folders: own.folders.filter((folder) => !isKnown(folder)) }))
        .filter((own) => own.folders.length > 0);
      yield* settings.updateSettings({ turnLimits: { ...current.turnLimits, folders } });
      return [...limited.flat(), ...folders];
    }
    return [...limited.flat(), ...loose];
  });

  /** What the file said when it last agreed with the settings. */
  let agreed: string | undefined;

  /** Makes settings and file agree, if this server keeps the file. Callers hold `changing`. */
  const agree = Effect.fn("turnLimits.agree")(function* () {
    const present = yield* readFile;
    if ((yield* keptBy(present)) !== null) return;
    const file = present.limits;
    const { turnLimits } = yield* settings.getSettings;
    // The seal only tells about what happened before this server started: an edit that is taken
    // back brings its old one along.
    const isEdited =
      present.text !== null &&
      (agreed === undefined ? file.seal !== sealOf(file) : present.text !== agreed);
    const saysNothing =
      isEmpty({ ...file, off: false }) &&
      (file.memory ?? null) === null &&
      file.projects.every((own) => isEmpty(own));
    if (!isLocked && (turnLimits === null ? !saysNothing : isEdited))
      yield* adopt(file, turnLimits !== null);
    else if (
      !isLocked &&
      turnLimits !== null &&
      turnLimits.memory === undefined &&
      file.memory !== undefined
    )
      yield* settings.updateSettings({
        turnLimits: { ...turnLimits, memory: file.memory },
      });
    const own = yield* spread();
    const { total, kinds, memory = null } = (yield* settings.getSettings).turnLimits ?? UNSET;
    const next: LimitsFile = {
      version: versionOf(memory),
      writtenBy: stateDir,
      total,
      kinds,
      ...(memory === null ? {} : { memory }),
      known: yield* readKnown.pipe(Effect.orElseSucceed(() => file.known ?? {})),
      projects: own,
    };
    const text = `${yield* encodeLimitsFile({ ...next, seal: sealOf(next) })}\n`;
    if (text !== present.text) {
      yield* writeFileStringAtomically({ filePath: limitsFile, contents: text }).pipe(
        Effect.provideContext(context),
      );
      yield* input.onWritten;
    }
    agreed = text;
  });

  const warn = (cause: unknown) =>
    Effect.logWarning("Could not make the limits of heavy commands agree", { cause });
  const sync = changing.withPermit(agree()).pipe(Effect.catch(warn));

  /** The file for a page: an edit by hand has become the setting before anyone sees it. */
  const readAgreed = Effect.gen(function* () {
    const present = yield* readFile;
    if (present.text === agreed) return present;
    yield* sync;
    return yield* readFile;
  });

  const settingsChanges = yield* settings.subscribeChanges;
  const identityChanges = yield* enrichment.subscribeChanges;
  yield* forkParked(
    Effect.gen(function* () {
      yield* sync;
      yield* Stream.merge(
        settingsChanges.pipe(Stream.as(undefined)),
        // Also how a project that was just added is noticed.
        Stream.fromSubscription(identityChanges).pipe(
          Stream.map(() => {
            known = undefined;
          }),
        ),
      ).pipe(
        Stream.debounce("500 millis"),
        Stream.runForEach(() => sync),
      );
    }),
  );

  /** Changes the limits in the settings, and the file that follows them before anyone is told. */
  const change = (update: Effect.Effect<unknown, TurnsControlError>) =>
    changing.withPermit(
      Effect.gen(function* () {
        const keeper = yield* readFile.pipe(Effect.flatMap(keptBy), Effect.mapError(failed));
        if (keeper !== null) {
          return yield* new TurnsControlError({
            reason:
              keeper === "other-server" || keeper === "installed-server"
                ? "kept-elsewhere"
                : "left-alone",
          });
        }
        yield* agree().pipe(Effect.mapError(failed));
        yield* update;
        yield* agree().pipe(Effect.mapError(failed));
      }),
    );

  const changeProject = Effect.fnUntraced(function* (
    project: ProjectId,
    update: (current: ProjectTurnLimits) => ProjectTurnLimits,
  ) {
    const all = yield* groups.pipe(Effect.mapError(failed));
    const group = all.find(({ ids }) => ids.includes(project));
    if (group === undefined) return yield* new TurnsControlError({ reason: "unknown-project" });
    const current = yield* settings.getSettings.pipe(Effect.mapError(failed));
    const next = update(ownOf(current, group) ?? NO_OWN_LIMITS);
    yield* Effect.forEach(group.ids, (id) => setOwn(id, isEmpty(next) ? undefined : next)).pipe(
      Effect.mapError(failed),
    );
    // From now on nothing in the settings doesn't mean that they were lost.
    if (current.turnLimits === null) {
      yield* settings.updateSettings({ turnLimits: UNSET }).pipe(Effect.mapError(failed));
    }
  });

  const withCount = <
    Limits extends {
      readonly total: number | null;
      readonly kinds: Readonly<Record<string, number>>;
    },
  >(
    limits: Limits,
    kind: string | null,
    count: number | null,
  ): Limits => {
    if (kind === null) return { ...limits, total: count };
    const { [kind]: _old, ...others } = limits.kinds;
    return { ...limits, kinds: count === null ? others : { ...others, [kind]: count } };
  };

  const updateLimits = (update: (limits: TurnLimits) => TurnLimits) =>
    settings.getSettings.pipe(
      Effect.flatMap(({ turnLimits }) =>
        settings.updateSettings({ turnLimits: update(turnLimits ?? UNSET) }),
      ),
      Effect.mapError(failed),
    );

  const setMemory = (memory: number | null) =>
    change(updateLimits((limits) => ({ ...limits, memory })));

  const setLimit: (input: TurnsSetLimitInput) => Effect.Effect<void, TurnsControlError> = Effect.fn(
    "turnLimits.setLimit",
  )(function* ({ project, kind, count }) {
    yield* change(
      project === null
        ? updateLimits((limits) => withCount(limits, kind, count))
        : changeProject(project, (limits) => withCount(limits, kind, count)),
    );
  });

  const setProjectOff = (project: ProjectId, off: boolean) =>
    change(changeProject(project, (limits) => ({ ...limits, off })));

  return { groups, readAgreed, keptBy, setLimit, setMemory, setProjectOff };
});
