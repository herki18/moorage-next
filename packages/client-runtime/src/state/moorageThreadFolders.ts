import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { WorktreeSetupSnapshot } from "@t3tools/contracts/worktreeSetup";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { M } from "gt-i18n";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  putBackAnswer,
  type PutBackAnswer,
  type WrongBranch,
  wrongBranchOf,
} from "../moorageMainFolder.ts";
import { checkoutOn, checkoutsOf } from "../moorageProjectStart.ts";
import type { ProjectEntry } from "../moorageSampleWork.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  runAtomCommand,
} from "./runtime.ts";
import type { EnvironmentProject } from "./shell.ts";

/** Each computer answers for its own threads' folders. */
export function createMoorageThreadFoldersEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    inspect: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-thread-folders:inspect",
      tag: WS_METHODS.moorageThreadFoldersInspect,
    }),
    startAnyway: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-thread-folders:start-anyway",
      tag: WS_METHODS.moorageThreadFoldersStartAnyway,
    }),
    /** Agents and people switch branches outside the app, so it asks again while it shows. */
    main: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:moorage-thread-folders:main",
      tag: WS_METHODS.moorageThreadFoldersMain,
      refreshIntervalMs: 30_000,
    }),
    putBack: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-thread-folders:put-back",
      tag: WS_METHODS.moorageThreadFoldersPutBack,
    }),
  };
}

/** Whether the setup script is what failed, so the agent can start without it. */
export const setupScriptFailed = (snapshot: WorktreeSetupSnapshot) =>
  snapshot.phase === "failed" &&
  snapshot.stages.some((stage) => stage.id === "setup-script" && stage.status === "failed");

/** A Project whose own folder on a computer is on another branch than the Project's. */
export interface MisplacedProject {
  readonly slug: string;
  readonly name: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly wrong: WrongBranch;
}

const NONE_MISPLACED: ReadonlyArray<MisplacedProject> = [];

/** The Projects on a computer whose own folder is on the wrong branch, for the phone apps. */
export function createMisplacedProjects<R, E>(app: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly threadFolders: Pick<
    ReturnType<typeof createMoorageThreadFoldersEnvironmentAtoms<R, E>>,
    "main" | "putBack"
  >;
  readonly projectsAtom: Atom.Atom<ReadonlyArray<ProjectEntry>>;
  readonly foldersAtom: Atom.Atom<ReadonlyArray<EnvironmentProject>>;
  readonly configValueAtom: (id: EnvironmentId) => Atom.Atom<ServerConfig | null>;
}) {
  const { registry, threadFolders } = app;

  const misplacedProjectsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlyArray<MisplacedProject> => {
      const config = get(app.configValueAtom(environmentId));
      if (config?.environment.capabilities.moorageThreadFolders !== true) return NONE_MISPLACED;
      const folders = get(app.foldersAtom);
      const misplaced = get(app.projectsAtom).flatMap((project) => {
        const { slug, name, branch } = project;
        const folder = checkoutOn(environmentId, checkoutsOf([project], folders), [project]);
        if (branch === "" || folder === undefined) return [];
        const main = get(
          threadFolders.main({ environmentId, input: { projectId: folder.id, branch } }),
        );
        const wrong = wrongBranchOf(
          Option.getOrNull(AsyncResult.value(main)),
          branch,
          folder.id,
          config.settings,
        );
        return wrong === null ? [] : [{ slug, name, environmentId, projectId: folder.id, wrong }];
      });
      return misplaced.length === 0 ? NONE_MISPLACED : misplaced;
    }).pipe(Atom.withLabel(`moorage-misplaced-projects:${environmentId}`)),
  );

  /** Puts the folder back, then asks for its state again, whatever the answer was. */
  async function putBack(project: MisplacedProject, m: M): Promise<PutBackAnswer> {
    const { environmentId, projectId, name } = project;
    const branch = project.wrong.expected;
    const target = { environmentId, input: { projectId, branch } };
    const result = await runAtomCommand(registry, threadFolders.putBack, target, {
      reportFailure: false,
      reportDefect: false,
    });
    registry.refresh(threadFolders.main(target));
    return putBackAnswer(result, { name, branch }, m);
  }

  return { misplacedProjectsAtom, putBack };
}
