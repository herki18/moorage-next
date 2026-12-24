import {
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  type AuthSessionState,
  AuthSourceControlWriteScope,
  sessionGrantsScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  MoorageClaimDefaultCheckoutInput,
  MoorageDefaultCheckout,
} from "@t3tools/contracts/moorageProducts";
import type {
  ProjectCloneSnapshot,
  ProjectCloneStartInput,
  ProjectCloneStartResult,
} from "@t3tools/contracts/projectClone";
import type { ProjectReadFileInput, ProjectReadFileResult } from "@t3tools/contracts/project";
import type { ServerConfig } from "@t3tools/contracts/server";
import { T3_PROJECT_FILE_NAME, type T3ProjectFile } from "@t3tools/contracts/t3ProjectFile";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  type CheckoutPatch,
  createProjectStart,
  type ProjectStartApp,
  projectsWithoutCode,
} from "../moorageProjectStart.ts";
import type { ProjectEntry } from "../moorageSampleWork.ts";
import { type AtomCommand, executeAtomQuery, runAtomCommand } from "./runtime.ts";
import type { EnvironmentProject } from "./shell.ts";

/** What a folder's t3.json says, or undefined when the computer did not answer. */
export async function readT3ProjectFile(
  registry: AtomRegistry.AtomRegistry,
  query: Atom.Atom<AsyncResult.AsyncResult<ProjectReadFileResult, unknown>>,
): Promise<T3ProjectFile | null | undefined> {
  const file = await executeAtomQuery(registry, query, {
    reportFailure: false,
    reportDefect: false,
  });
  if (file._tag === "Failure") return undefined;
  return file.value.exists === false || file.value.truncated
    ? null
    : parseT3ProjectFile(file.value.contents);
}

/**
 * Whether a project's code came in while the app looked on: its clone is done, or it ran and is
 * gone. The server forgets a finished clone after half a minute, which a phone can sleep through.
 * What was read of the folder before then, such as that it is no repository, no longer holds.
 */
export function createCodeArrivedAtom(
  projectClone: Atom.Atom<ProjectCloneSnapshot | "pending" | null>,
): Atom.Atom<boolean> {
  type Seen = "running" | "arrived" | null;
  const seenAtom = Atom.make((get): Seen => {
    const clone = get(projectClone);
    const before = Option.getOrNull(get.self<Seen>());
    if (clone === "pending") return before;
    if (clone === null) return before === null ? null : "arrived";
    if (clone.phase === "running") return "running";
    return clone.phase === "done" ? "arrived" : null;
  });
  return Atom.map(seenAtom, (seen) => seen === "arrived");
}

/** A computer a Project's code can be got onto now. */
export interface CodeComputer {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

interface ProjectsToGet {
  readonly projects: ReadonlyArray<ProjectEntry>;
  /** Never empty while there are projects. */
  readonly computers: ReadonlyArray<CodeComputer>;
}

const NOTHING: ProjectsToGet = { projects: [], computers: [] };

type EnvironmentCommand<I, A> = AtomCommand<
  { readonly environmentId: EnvironmentId; readonly input: I },
  A,
  unknown
>;

/**
 * Projects' code in the phone apps: for the new-task picker, the Projects whose code is nowhere yet
 * and getting it; and taking over the folders that were on a computer before the Project was.
 */
export function createProjectStartAtoms(app: {
  readonly registry: AtomRegistry.AtomRegistry;
  /** The server that keeps the Products. */
  readonly homeAtom: Atom.Atom<EnvironmentId | null>;
  readonly projectsAtom: Atom.Atom<ReadonlyArray<ProjectEntry>>;
  readonly foldersAtom: Atom.Atom<ReadonlyArray<EnvironmentProject>>;
  readonly environmentsAtom: Atom.Atom<
    ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly environmentLabel: string;
      readonly connectionState: string;
    }>
  >;
  readonly hasSnapshotAtom: (id: EnvironmentId) => Atom.Atom<boolean>;
  readonly sessionStateAtom: (
    id: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
  readonly configValueAtom: (id: EnvironmentId) => Atom.Atom<ServerConfig | null>;
  readonly projectClones: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: {};
  }) => Atom.Atom<AsyncResult.AsyncResult<ReadonlyArray<ProjectCloneSnapshot>, unknown>>;
  readonly startProjectClone: EnvironmentCommand<ProjectCloneStartInput, ProjectCloneStartResult>;
  readonly claimDefaultCheckout: EnvironmentCommand<
    MoorageClaimDefaultCheckoutInput,
    MoorageDefaultCheckout | null
  >;
  readonly newProjectId: ProjectStartApp["newProjectId"];
  /** The list `projectsAtom` is made from, which can be a copy kept from before. */
  readonly productsList: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: {};
  }) => Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>>;
  readonly readFile: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: ProjectReadFileInput;
  }) => Atom.Atom<AsyncResult.AsyncResult<ProjectReadFileResult, unknown>>;
  readonly updateProject: EnvironmentCommand<
    { readonly projectId: ProjectId } & CheckoutPatch,
    unknown
  >;
}) {
  const { registry } = app;
  const quiet = { reportFailure: false, reportDefect: false };
  const grants = (
    session: AsyncResult.AsyncResult<AuthSessionState, unknown>,
    scope: AuthEnvironmentScope,
  ) => session._tag === "Success" && sessionGrantsScope(session.value, scope);

  const { getCode, adoptFoundCheckouts } = createProjectStart({
    folders: () => registry.get(app.foldersAtom),
    clonesOn: (environmentId) =>
      AsyncResult.getOrElse(
        registry.get(app.projectClones({ environmentId, input: {} })),
        () => [],
      ),
    settingsOf: (environmentId) => registry.get(app.configValueAtom(environmentId))?.settings,
    hasScope: (environmentId, scope) =>
      grants(registry.get(app.sessionStateAtom(environmentId)), scope),
    newProjectId: app.newProjectId,
    startProjectClone: (target) => runAtomCommand(registry, app.startProjectClone, target, quiet),
    claimDefaultCheckout: async (project, checkout, { replaces, made }) => {
      const home = registry.get(app.homeAtom);
      if (home === null) return null;
      const claimed = await runAtomCommand(
        registry,
        app.claimDefaultCheckout,
        {
          environmentId: home,
          input: {
            project,
            checkout,
            ...(replaces === undefined ? {} : { replaces }),
            ...(made ? { made } : {}),
          },
        },
        quiet,
      );
      return claimed._tag === "Success" ? claimed.value : null;
    },
    projectFile: (environmentId, cwd) =>
      readT3ProjectFile(
        registry,
        app.readFile({
          environmentId,
          input: { cwd, relativePath: T3_PROJECT_FILE_NAME, allowMissing: true },
        }),
      ),
    updateProject: async ({ environmentId, projectId }, patch) => {
      const input = { projectId, ...patch };
      return (
        (await runAtomCommand(registry, app.updateProject, { environmentId, input }, quiet))
          ._tag === "Success"
      );
    },
  });

  /**
   * Whether this phone may take folders over: it has to change the Products and the folder's own
   * settings. Known for each connected computer, or nothing is done yet.
   */
  const mayAdoptAtom = Atom.make((get) => {
    const home = get(app.homeAtom);
    if (home === null || !grants(get(app.sessionStateAtom(home)), AuthOrchestrationOperateScope))
      return false;
    const connected = get(app.environmentsAtom).filter(
      ({ connectionState }) => connectionState === "connected",
    );
    // An old copy may not know that a person chose no default, or another folder, since.
    const list = get(app.productsList({ environmentId: home, input: {} }));
    return (
      list._tag === "Success" &&
      !list.waiting &&
      connected.some(({ environmentId }) => environmentId === home) &&
      connected.every(
        ({ environmentId }) =>
          get(app.hasSnapshotAtom(environmentId)) &&
          grants(get(app.sessionStateAtom(environmentId)), AuthOrchestrationOperateScope) &&
          get(app.configValueAtom(environmentId)) !== null,
      )
    );
  });

  /** For as long as the app is open, as `watchFoundCheckouts` on the web. */
  const watchFoundCheckouts = () => {
    const adopt = () => {
      if (registry.get(mayAdoptAtom)) adoptFoundCheckouts(registry.get(app.projectsAtom));
    };
    const stops = [mayAdoptAtom, app.projectsAtom, app.foldersAtom].map((atom) =>
      registry.subscribe(atom as Atom.Atom<unknown>, adopt),
    );
    adopt();
    return () => {
      for (const stop of stops) stop();
    };
  };

  const projectsToGetAtom = Atom.make((get): ProjectsToGet => {
    const connected = get(app.environmentsAtom).filter(
      ({ connectionState }) => connectionState === "connected",
    );
    // Until a computer has said which folders it has, a Project's code may well be there.
    if (!connected.every(({ environmentId }) => get(app.hasSnapshotAtom(environmentId))))
      return NOTHING;
    const computers = connected.flatMap(({ environmentId, environmentLabel }) => {
      // Read while the list shows, so that starting joins a clone that already runs.
      get(app.projectClones({ environmentId, input: {} }));
      const session = get(app.sessionStateAtom(environmentId));
      return grants(session, AuthSourceControlWriteScope) &&
        grants(session, AuthOrchestrationOperateScope) &&
        get(app.configValueAtom(environmentId)) !== null
        ? [{ environmentId, label: environmentLabel }]
        : [];
    });
    if (computers.length === 0) return NOTHING;
    const projects = projectsWithoutCode(get(app.projectsAtom), get(app.foldersAtom));
    return projects.length === 0 ? NOTHING : { projects, computers };
  }).pipe(Atom.withLabel("moorage-projects-to-get"));

  return { projectsToGetAtom, getCode, watchFoundCheckouts };
}
