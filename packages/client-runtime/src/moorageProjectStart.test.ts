import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { MoorageDefaultCheckout } from "@t3tools/contracts/moorageProducts";
import type { ProjectCloneSnapshot, ProjectCloneStartInput } from "@t3tools/contracts/projectClone";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import { createProjectStart, projectsWithoutCode } from "./moorageProjectStart.ts";
import type { ProjectEntry } from "./moorageSampleWork.ts";
import type { EnvironmentProject } from "./state/shell.ts";

const LINUX = EnvironmentId.make("linux");
const GONE = ProjectId.make("gone");

const checkout = (projectId: ProjectId): MoorageDefaultCheckout => ({
  environmentId: LINUX,
  projectId,
  workspaceRoot: "/home/me/code/github.com/owner/name",
});

const project = (defaults: ReadonlyArray<MoorageDefaultCheckout> = []): ProjectEntry => ({
  slug: "app",
  name: "App",
  monogram: "AP",
  product: "Shop",
  repository: "github.com/owner/name",
  branch: "develop",
  setup: "make setup",
  checks: "",
  items: [],
  milestones: [],
  defaultCheckouts: defaults,
  revision: 1,
});

function setup(input: { clones?: ReadonlyArray<ProjectCloneSnapshot>; scopes?: boolean } = {}) {
  const started: Array<ProjectCloneStartInput> = [];
  const claimed: Array<unknown> = [];
  const start = createProjectStart({
    folders: () => [],
    clonesOn: () => input.clones ?? [],
    settingsOf: () => null,
    hasScope: () => input.scopes ?? true,
    newProjectId: () => ProjectId.make(`clone-${started.length + 1}`),
    startProjectClone: async ({ input: clone }) => {
      started.push(clone);
      return AsyncResult.success({
        projectId: clone.projectId,
        cwd: "/home/me/code/github.com/owner/name",
        remoteUrl: "https://github.com/owner/name",
        repository: null,
      });
    },
    claimDefaultCheckout: async (slug, made, options) => {
      claimed.push({ slug, projectId: made.projectId, ...options });
      return made;
    },
  });
  return { ...start, started, claimed };
}

describe("getCode", () => {
  it("clones once for two starts, and replaces a default whose folder is gone", async () => {
    const { getCode, started, claimed } = setup();
    const app = project([checkout(GONE)]);
    const both = await Promise.all([getCode(app, LINUX), getCode(app, LINUX)]);

    const ref = { environmentId: LINUX, projectId: ProjectId.make("clone-1") };
    expect(both).toEqual([{ ref }, { ref }]);
    expect(started).toMatchObject([
      {
        title: "App",
        remoteUrl: "https://github.com/owner/name",
        branch: "develop",
        destinationPath: "~/code/github.com/owner/name",
        defaultThreadEnvMode: "worktree",
        setup: { command: "make setup", inCheckout: false },
      },
    ]);
    expect(claimed).toEqual([{ slug: "app", projectId: "clone-1", replaces: GONE, made: true }]);
  });

  it("joins a clone of the repository that another app started", async () => {
    const running = {
      projectId: ProjectId.make("theirs"),
      phase: "running",
      remoteUrl: "git@github.com:Owner/Name.git",
      repository: null,
    } as ProjectCloneSnapshot;
    const { getCode, started } = setup({ clones: [running] });
    expect(await getCode(project(), LINUX)).toEqual({
      ref: { environmentId: LINUX, projectId: "theirs" },
    });
    expect(started).toEqual([]);
  });

  it("asks for no setup, which the computer would refuse, without the right to save one", async () => {
    const { getCode, started } = setup({ scopes: false });
    await getCode(project(), LINUX);
    expect(started[0]).not.toHaveProperty("setup");
  });
});

it("offers no Project whose code is still on its way", () => {
  // A folder names its repository only once the clone is done.
  const cloning = { environmentId: LINUX, id: ProjectId.make("clone-1"), repositoryIdentity: null };
  const app = project([checkout(cloning.id)]);
  expect(projectsWithoutCode([app], [cloning as EnvironmentProject])).toEqual([]);
  expect(projectsWithoutCode([app], [])).toEqual([app]);
});
