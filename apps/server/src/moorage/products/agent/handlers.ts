import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  isForgottenMoorageCheckout,
  MoorageProductNotFoundError,
  MoorageProductsUnavailableError,
  type MoorageProject,
} from "@t3tools/contracts/moorageProducts";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProjectCloneSnapshot } from "@t3tools/contracts/projectClone";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as SessionStore from "../../../auth/SessionStore.ts";
import { assertNotLinked } from "../../../mcp/linkOrigin.ts";
import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import { assertFullAccess, loadCaller, MAX_WAIT_TIMEOUT_MS } from "../../../mcp/threadAccess.ts";
import { type ProjectListRow, ProjectToolkit } from "../../../mcp/toolkits/project/tools.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import { makeOnMainServer } from "../../mainServer/MainServerChoice.ts";
import * as CheckoutClone from "../CheckoutClone.ts";
import * as ProductStore from "../ProductStore.ts";
import { isCheckoutOf, repositoryKey } from "../repository.ts";
import { ProjectCheckoutToolkit } from "./tools.ts";

const PAGE = 100;
/**
 * Long enough for most clones; a longer one goes on, and the apps show how it ends. A peer link's
 * request is dropped after about 100 idle seconds, so a linked environment's answer stays below.
 */
const CLONE_WAIT = MAX_WAIT_TIMEOUT_MS;

/** A link sends every field, so a fork keeps its `origin`; only a list shown to an agent is shortened. */
type Folder = Pick<ProjectListRow, "id" | "title" | "workspaceRoot" | "repositoryIdentity">;

/** What one computer holds: every T3 Code project there, or why they could not be read. */
type Folders =
  | { readonly projects: ReadonlyArray<Folder>; readonly unread?: undefined }
  | { readonly projects?: undefined; readonly unread: string };

interface Page {
  readonly projects: ReadonlyArray<Folder>;
  readonly nextCursor: number | null;
}

const readAll = Effect.fn("ProjectCheckoutTools.readAll")(function* <E, R>(
  page: (cursor: number) => Effect.Effect<Page, E, R>,
) {
  const projects: Array<Folder> = [];
  for (let cursor: number | null = 0; cursor !== null;) {
    const read: Page = yield* page(cursor);
    projects.push(...read.projects);
    cursor = read.nextCursor;
  }
  return projects;
});

const failure = (message: string) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message });

const stateOf = (clone: ProjectCloneSnapshot | null) => {
  if (clone === null || clone.phase === "done") return { state: "ready" as const };
  if (clone.phase === "running") return { state: "cloning" as const };
  return {
    state: "failed" as const,
    error: clone.error ?? (clone.phase === "cancelled" ? "The clone was cancelled." : "Failed."),
  };
};

const make = Effect.gen(function* () {
  const store = yield* Effect.serviceOption(ProductStore.ProductStore);
  const onMain = yield* makeOnMainServer;
  const sessions = yield* Effect.serviceOption(SessionStore.SessionStore);

  /**
   * Whether the caller may still save the clone's setup once git is done. A thread need not still
   * be in its turn, since a clone often outlasts it, but it must not have been deleted or lowered
   * below full access; a client, such as a peer link, must still have its session.
   */
  const setupAllowed = Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    if (scope.client !== undefined) {
      if (Option.isNone(sessions)) return false;
      const active = yield* sessions.value.listActive();
      if (!active.some((session) => session.sessionId === scope.client?.sessionId)) return false;
    }
    const caller = yield* loadCaller();
    yield* assertNotLinked(caller, "change projects");
    yield* assertFullAccess(caller, "Saving a project's setup needs full access.");
    return true;
  }).pipe(Effect.orElseSucceed(() => false));

  const projectNamed = Effect.fn("ProjectCheckoutTools.project")(function* (slug: string) {
    const service = yield* onMain(store).pipe(
      Effect.mapError((operation) => new MoorageProductsUnavailableError({ operation })),
    );
    const { products } = yield* service.list;
    const found = products.flatMap((product) => product.projects).find((p) => p.slug === slug);
    if (found === undefined)
      return yield* new MoorageProductNotFoundError({ kind: "project", slug });
    return { service, project: found };
  });

  /** This computer's projects, or a linked environment's, read through its link. */
  const foldersOn = Effect.fn("ProjectCheckoutTools.foldersOn")(function* (
    environmentId: EnvironmentId,
  ) {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    if (environmentId === scope.environmentId) {
      const projects = yield* ProjectService.ProjectService;
      return {
        projects: yield* readAll((cursor) => projects.listPage({ cursor, limit: PAGE })).pipe(
          Effect.mapError(() => failure("This computer's projects could not be read.")),
        ),
      } satisfies Folders;
    }
    const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
    if (Option.isNone(forwarding))
      return { unread: "This server cannot reach linked environments." } satisfies Folders;
    return yield* readAll((cursor) =>
      forwarding.value.call(scope, ProjectToolkit.tools.t3_project_list, environmentId, {
        environmentId,
        cursor,
        limit: PAGE,
      }),
    ).pipe(
      Effect.map((projects): Folders => ({ projects })),
      Effect.catch((error) => Effect.succeed<Folders>({ unread: error.message })),
    );
  });

  /**
   * Every computer that has or had the Project's code, or can be asked: here and each link. With
   * `only`, just that one, when it is one of them.
   */
  const computersOf = Effect.fn("ProjectCheckoutTools.computers")(function* (
    project: MoorageProject,
    only?: EnvironmentId,
  ) {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const here = yield* (yield* ServerEnvironment.ServerEnvironment).getDescriptor;
    const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
    const links =
      Option.isNone(forwarding) || scope.linkedEnvironments === false
        ? []
        : (yield* forwarding.value.links(scope).pipe(Effect.orElseSucceed(() => ({ links: [] }))))
            .links;
    const named = new Map<EnvironmentId, { readonly name: string; readonly expired: boolean }>();
    named.set(scope.environmentId, { name: here.label, expired: false });
    for (const link of links)
      named.set(link.environmentId, { name: link.label, expired: link.status === "expired" });
    const kept = [
      ...(project.defaultCheckouts ?? []).map((entry) => entry.environmentId),
      ...(project.noDefaultOn ?? []),
      ...(project.forgottenCheckouts ?? []).map((entry) => entry.environmentId),
    ];
    const key = repositoryKey(project.repository);
    return yield* Effect.forEach(
      [...new Set([...named.keys(), ...kept])].filter(
        (environmentId) => only === undefined || environmentId === only,
      ),
      Effect.fnUntraced(function* (environmentId) {
        const known = named.get(environmentId);
        const folders: Folders =
          known === undefined
            ? { unread: "Not linked to this computer, so its checkouts cannot be read from here." }
            : known.expired
              ? { unread: "Its link expired; link it again there." }
              : yield* foldersOn(environmentId);
        const forgotten = (project.forgottenCheckouts ?? []).filter(
          (entry) => entry.environmentId === environmentId,
        );
        const kept = project.defaultCheckouts?.find(
          (entry) => entry.environmentId === environmentId,
        );
        return {
          environmentId,
          name: known?.name ?? environmentId,
          folders,
          computer: {
            environmentId,
            name: known?.name ?? environmentId,
            ...(environmentId === scope.environmentId ? { here: true as const } : {}),
            ...(folders.unread === undefined ? {} : { unread: folders.unread }),
            checkouts: (folders.projects ?? [])
              .filter(
                (folder) =>
                  isCheckoutOf(key, folder) &&
                  !isForgottenMoorageCheckout(project, { environmentId, projectId: folder.id }),
              )
              .map((folder) => ({
                projectId: folder.id,
                workspaceRoot: folder.workspaceRoot,
                title: folder.title,
              })),
            default:
              kept === undefined
                ? null
                : { projectId: kept.projectId, workspaceRoot: kept.workspaceRoot },
            ...(project.noDefaultOn?.includes(environmentId) ? { noDefault: true as const } : {}),
            ...(forgotten.length === 0
              ? {}
              : { forgotten: forgotten.map((entry) => entry.projectId) }),
          },
        };
      }),
      { concurrency: "unbounded" },
    );
  });

  const codeOf = (project: MoorageProject): CheckoutClone.ProjectCode => ({
    name: project.name,
    repository: project.repository,
    branch: project.branch,
    setup: project.setup,
  });

  /**
   * Clones here for an agent. In MCP, full access is what saving a project's scripts takes
   * (`t3_project_update`), so the clone keeps its setup as the button's does for a session that
   * may save scripts. Setup runs in new worktrees, never in the checkout, so nothing runs now.
   */
  const cloneHere = Effect.fn("ProjectCheckoutTools.cloneHere")(function* (
    code: CheckoutClone.ProjectCode,
  ) {
    const services = yield* Effect.context<
      McpInvocationContext.McpInvocationContext | ThreadManagementService.ThreadManagementService
    >();
    const started = yield* CheckoutClone.cloneProject(code, {
      runsCommands: false,
      savesSetup: true,
      stillAllowed: Effect.provide(setupAllowed, services),
    }).pipe(Effect.mapError((error) => failure(error.message)));
    const ended = yield* CheckoutClone.awaitEnd(started.projectId, CLONE_WAIT);
    return { projectId: started.projectId, workspaceRoot: started.cwd, ...stateOf(ended) };
  });

  /** Asks a linked environment to clone, with what only this server knows of the Project. */
  const cloneThere = Effect.fn("ProjectCheckoutTools.cloneThere")(function* (
    target: EnvironmentId,
    project: MoorageProject,
  ) {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
    if (Option.isNone(forwarding))
      return yield* failure("This server cannot reach linked environments.");
    return yield* forwarding.value.call(
      scope,
      ProjectCheckoutToolkit.tools.project_get_code,
      target,
      { project: project.slug, code: codeOf(project) },
    );
  });

  return {
    project_checkouts: McpToolAccess.reads(({ project: slug }) =>
      Effect.gen(function* () {
        yield* McpInvocationContext.requireMcpCapability("project-code");
        const { project } = yield* projectNamed(slug);
        const computers = yield* computersOf(project);
        return {
          name: project.name,
          repository: project.repository,
          branch: project.branch,
          computers: computers.map((entry) => entry.computer),
        };
      }),
    ),
    project_get_code: McpToolAccess.writesEnvironment((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        // A linked server that keeps the Project asks with its code, which wins over any Project
        // of the same name here: this computer may keep Products of its own.
        if (input.code !== undefined) {
          if (scope.client?.linked !== true)
            return yield* failure(
              "`code` is sent only by a linked server that keeps Projects. Omit it.",
            );
          const cloned = yield* cloneHere(input.code);
          return { environmentId: scope.environmentId, ...cloned, cloned: true, default: false };
        }
        yield* onMain(store).pipe(
          Effect.mapError((operation) => new MoorageProductsUnavailableError({ operation })),
        );
        yield* McpInvocationContext.requireMcpCapability("project-code");
        const { service, project } = yield* projectNamed(input.project);
        const target = input.environmentId ?? scope.environmentId;
        const [computer] = yield* computersOf(project, target);
        if (computer === undefined)
          return yield* failure(
            `${target} is not this computer or one linked to it. See project_checkouts.`,
          );
        if (computer.folders.unread !== undefined)
          return yield* failure(`${computer.name}: ${computer.folders.unread}`);
        const kept = computer.computer.default;
        const existing =
          computer.computer.checkouts.find((folder) => folder.projectId === kept?.projectId) ??
          computer.computer.checkouts[0];
        if (existing !== undefined) {
          const claimed =
            kept !== null || computer.computer.noDefault
              ? kept
              : yield* service.claimDefaultCheckout({
                  project: project.slug,
                  checkout: {
                    environmentId: target,
                    projectId: existing.projectId,
                    workspaceRoot: existing.workspaceRoot,
                  },
                });
          return {
            environmentId: target,
            projectId: existing.projectId,
            workspaceRoot: existing.workspaceRoot,
            cloned: false,
            state: "ready" as const,
            default: claimed?.projectId === existing.projectId,
          };
        }
        // A clone still running there, as a kept default still cloning is, is joined there.
        const cloned =
          target === scope.environmentId
            ? yield* cloneHere(codeOf(project))
            : yield* cloneThere(target, project);
        // Only a finished clone is made the default: a failed one would stick, since nothing closes
        // it as the dialog does. One still cloning is claimed by the next call, which joins it.
        // The caller is checked again, since its access may have changed during the wait.
        if (cloned.state !== "ready" || !(yield* setupAllowed))
          return { ...cloned, environmentId: target, cloned: true, default: false };
        // A default that no longer exists there gives way, as it does for the button.
        const stale =
          kept !== null && !computer.folders.projects.some((folder) => folder.id === kept.projectId)
            ? kept.projectId
            : undefined;
        const claimed = yield* service.claimDefaultCheckout({
          project: project.slug,
          checkout: {
            environmentId: target,
            projectId: cloned.projectId,
            workspaceRoot: cloned.workspaceRoot,
          },
          made: true,
          ...(stale === undefined ? {} : { replaces: stale }),
        });
        return {
          ...cloned,
          environmentId: target,
          cloned: true,
          default: claimed?.projectId === cloned.projectId,
        };
      }),
    ),
  } satisfies McpToolAccess.Handlers<typeof ProjectCheckoutToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(ProjectCheckoutToolkit, make);
