import {
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  type AuthSessionState,
  AuthSourceControlWriteScope,
  sessionGrantsScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  MoorageClaimDefaultCheckoutInput,
  MoorageDefaultCheckout,
} from "@t3tools/contracts/moorageProducts";
import type {
  ProjectCloneSnapshot,
  ProjectCloneStartInput,
  ProjectCloneStartResult,
} from "@t3tools/contracts/projectClone";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  createProjectStart,
  type ProjectStartApp,
  projectsWithoutCode,
} from "../moorageProjectStart.ts";
import type { ProjectEntry } from "../moorageSampleWork.ts";
import { type AtomCommand, runAtomCommand } from "./runtime.ts";
import type { EnvironmentProject } from "./shell.ts";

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

/** The phone apps' new-task picker: the Projects whose code is nowhere yet, and getting it. */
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
}) {
  const { registry } = app;
  const quiet = { reportFailure: false, reportDefect: false };
  const grants = (
    session: AsyncResult.AsyncResult<AuthSessionState, unknown>,
    scope: AuthEnvironmentScope,
  ) => session._tag === "Success" && sessionGrantsScope(session.value, scope);

  const { getCode } = createProjectStart({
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
  });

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

  return { projectsToGetAtom, getCode };
}
