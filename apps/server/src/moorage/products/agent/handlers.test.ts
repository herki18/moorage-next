import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  type Project,
  type ProjectCloneStartInput,
  ProjectId,
  ProviderInstanceId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type { Tool } from "effect/ai";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import { liveThreadShell } from "../../../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as VcsStatusBroadcaster from "../../../vcs/VcsStatusBroadcaster.ts";
import * as T3ProjectFileLoader from "../../../project/T3ProjectFileLoader.ts";
import * as CheckoutSetup from "../CheckoutSetup.ts";
import * as ProductsDatabase from "../ProductsDatabase.ts";
import * as ProductStore from "../ProductStore.ts";
import * as CheckoutHandlers from "./handlers.ts";
import { ProjectCheckoutToolkit } from "./tools.ts";

const HOME = EnvironmentId.make("home");
const WINDOWS = EnvironmentId.make("windows-pc");
const THREAD = ThreadId.make("Start on the app");
const CODE = "/home/user/code";

const folder = (id: string, workspaceRoot: string, remote: string | null): Project => ({
  id: ProjectId.make(id),
  title: id,
  workspaceRoot,
  repositoryIdentity:
    remote === null
      ? null
      : {
          canonicalKey: remote,
          locator: { source: "git-remote", remoteName: "origin", remoteUrl: `https://${remote}` },
        },
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: null,
});

const setup = (options: {
  readonly runtimeMode?: RuntimeMode;
  readonly folders?: ReadonlyArray<Project>;
}) =>
  Effect.gen(function* () {
    const started: Array<ProjectCloneStartInput> = [];
    const base = McpToolkitSupport.makeMcpTestBaseLayer({
      name: "moorage-checkout-tools",
      environmentDescriptor: {
        environmentId: HOME,
        label: "Linux server",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0",
        capabilities: { repositoryIdentity: true },
      },
      settings: { addProjectBaseDirectory: CODE, ghqCloneLayout: true },
    });
    const overrides = Layer.mergeAll(
      Layer.effect(
        ThreadManagement.ThreadManagementService,
        Effect.map(ThreadManagement.ThreadManagementService, (real) =>
          ThreadManagement.ThreadManagementService.of({
            ...real,
            getThreadShell: (threadId) =>
              Effect.succeed(
                liveThreadShell(threadId, { runtimeMode: options.runtimeMode ?? "full-access" }),
              ),
          }),
        ),
      ),
      Layer.effect(
        ProjectService.ProjectService,
        Effect.map(ProjectService.ProjectService, (real) =>
          ProjectService.ProjectService.of({
            ...real,
            listPage: () => Effect.succeed({ projects: options.folders ?? [], nextCursor: null }),
          }),
        ),
      ),
      // Git is not run: the clone is recorded as started and is then done.
      Layer.effect(
        ProjectCloneTracker.ProjectCloneTracker,
        Effect.map(ProjectCloneTracker.ProjectCloneTracker, (real) =>
          ProjectCloneTracker.ProjectCloneTracker.of({
            ...real,
            start: (input) =>
              Effect.sync(() => {
                started.push(input);
                return {
                  projectId: input.projectId,
                  cwd: input.destinationPath,
                  remoteUrl: input.remoteUrl ?? "",
                  repository: null,
                };
              }),
            stream: Stream.make([]),
          }),
        ),
      ),
    ).pipe(Layer.provideMerge(base));
    const built = yield* Layer.build(
      McpToolAccess.HandlersLayer.layer(CheckoutHandlers.layer).pipe(
        Layer.provideMerge(ProductStore.layer.pipe(Layer.provide(ProductsDatabase.layerMemory))),
        Layer.provideMerge(
          Layer.mergeAll(
            CheckoutSetup.layer.pipe(Layer.provide(T3ProjectFileLoader.layer)),
            Layer.succeed(
              VcsStatusBroadcaster.VcsStatusBroadcaster,
              {} as unknown as VcsStatusBroadcaster.VcsStatusBroadcaster["Service"],
            ),
          ),
        ),
        Layer.provideMerge(overrides),
      ),
    );
    const toolkit = yield* ProjectCheckoutToolkit.pipe(Effect.provideContext(built));
    const call = <Name extends keyof typeof ProjectCheckoutToolkit.tools>(
      name: Name,
      params: Parameters<typeof toolkit.handle<Name>>[1],
    ) =>
      toolkit.handle(name, params).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map(
          (chunk) =>
            chunk.at(-1)!.result as Tool.Success<(typeof ProjectCheckoutToolkit.tools)[Name]>,
        ),
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          environmentId: HOME,
          requestNamespace: "provider-session-1",
          thread: {
            threadId: THREAD,
            providerSessionId: "provider-session-1",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration", "work"]),
          issuedAt: 1,
        }),
        Effect.provideContext(built),
      );
    const products = yield* ProductStore.ProductStore.pipe(Effect.provideContext(built));
    const product = yield* products.addProduct({ name: "Acme" });
    yield* products.addProject({
      product: product.slug,
      repository: "github.com/acme/app",
      branch: "develop",
      setup: "vp i",
    });
    return { call, products, started };
  });

describe("Project checkout tools", () => {
  it.effect("name each computer with its checkouts and its default", () =>
    Effect.gen(function* () {
      const { call, products } = yield* setup({
        folders: [
          folder("app", `${CODE}/github.com/acme/app`, "github.com/acme/app"),
          folder("app-old", "/home/user/old/app", "github.com/acme/app"),
          folder("notes", "/home/user/notes", null),
        ],
      });
      yield* products.claimDefaultCheckout({
        project: "app",
        checkout: {
          environmentId: HOME,
          projectId: ProjectId.make("app"),
          workspaceRoot: `${CODE}/github.com/acme/app`,
        },
      });
      yield* products.forgetCheckout({
        project: "app",
        checkout: { environmentId: HOME, projectId: ProjectId.make("app-old") },
      });
      yield* products.claimDefaultCheckout({
        project: "app",
        checkout: {
          environmentId: WINDOWS,
          projectId: ProjectId.make("app-windows"),
          workspaceRoot: "C:\\code\\app",
        },
      });

      const read = yield* call("project_checkouts", { project: "app" });

      assert.deepStrictEqual(read.computers, [
        {
          environmentId: HOME,
          name: "Linux server",
          here: true,
          checkouts: [
            {
              projectId: ProjectId.make("app"),
              workspaceRoot: `${CODE}/github.com/acme/app`,
              title: "app",
            },
          ],
          default: {
            projectId: ProjectId.make("app"),
            workspaceRoot: `${CODE}/github.com/acme/app`,
          },
          forgotten: [ProjectId.make("app-old")],
        },
        {
          environmentId: WINDOWS,
          name: WINDOWS,
          unread: "Not linked to this computer, so its checkouts cannot be read from here.",
          checkouts: [],
          default: { projectId: ProjectId.make("app-windows"), workspaceRoot: "C:\\code\\app" },
        },
      ]);
    }),
  );

  it.effect("clone onto this computer as Get the code does, and make it the default", () =>
    Effect.gen(function* () {
      const { call, products, started } = yield* setup({});

      const got = yield* call("project_get_code", { project: "app" });

      const [clone] = started;
      assert.deepInclude(clone, {
        title: "App",
        remoteUrl: "https://github.com/acme/app",
        destinationPath: `${CODE}/github.com/acme/app`,
        branch: "develop",
        setup: { command: "vp i", inCheckout: false },
      });
      assert.deepStrictEqual(got, {
        environmentId: HOME,
        projectId: clone!.projectId,
        workspaceRoot: `${CODE}/github.com/acme/app`,
        cloned: true,
        state: "ready",
        default: true,
      });
      const { products: list } = yield* products.list;
      assert.deepStrictEqual(list[0]!.projects[0]!.defaultCheckouts, [
        {
          environmentId: HOME,
          projectId: clone!.projectId,
          workspaceRoot: `${CODE}/github.com/acme/app`,
        },
      ]);
    }),
  );

  it.effect("refuse a turn that may not change projects, and say why", () =>
    Effect.gen(function* () {
      const { call, started } = yield* setup({ runtimeMode: "approval-required" });

      const refused = yield* Effect.flip(call("project_get_code", { project: "app" }));

      assert.instanceOf(refused, OrchestratorMcpFailure);
      assert.strictEqual(refused.code, "capability_denied");
      assert.include(refused.message, "full-access");
      assert.lengthOf(started, 0);
    }),
  );
});
