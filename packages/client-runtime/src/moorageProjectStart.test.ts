import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { MoorageDefaultCheckout } from "@t3tools/contracts/moorageProducts";
import type { ProjectScript } from "@t3tools/contracts/project";
import type { ProjectCloneSnapshot, ProjectCloneStartInput } from "@t3tools/contracts/projectClone";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { T3ProjectFile } from "@t3tools/contracts/t3ProjectFile";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import { createProjectStart, projectsWithoutCode } from "./moorageProjectStart.ts";
import type { ProjectEntry } from "./moorageWorkShapes.ts";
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

function setup(
  input: {
    clones?: ReadonlyArray<ProjectCloneSnapshot>;
    scopes?: boolean;
    file?: T3ProjectFile | null | undefined;
    saves?: boolean;
    folders?: ReadonlyArray<EnvironmentProject>;
  } = {},
) {
  const started: Array<ProjectCloneStartInput> = [];
  const claimed: Array<unknown> = [];
  const updated: Array<unknown> = [];
  const start = createProjectStart({
    folders: () => input.folders ?? [],
    clonesOn: () => input.clones ?? [],
    settingsOf: () => DEFAULT_SERVER_SETTINGS,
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
    projectFile: async () => ("file" in input ? input.file : null),
    updateProject: async (_ref, patch) => {
      updated.push(patch);
      return input.saves ?? true;
    },
  });
  return { ...start, started, claimed, updated };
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

it("a folder that was there first keeps what was chosen, and is tried again until it is saved", async () => {
  const found = {
    environmentId: LINUX,
    id: ProjectId.make("mine"),
    title: "name",
    workspaceRoot: "/home/me/name",
    scripts: [],
  };
  const adopt = async (input: Parameters<typeof setup>[0], title = found.title) => {
    const { adoptFound, claimed, updated } = setup(input);
    await adoptFound(project(), { ...found, title });
    return { claimed: claimed.length, updated };
  };

  expect(await adopt({})).toEqual({
    claimed: 1,
    updated: [
      {
        title: "App",
        defaultThreadEnvMode: "worktree",
        scripts: [expect.objectContaining({ command: "make setup", runOnWorktreeCreate: true })],
      },
    ],
  });
  const own = { name: "Own", command: "own setup", runOnWorktreeCreate: true };
  const file = { defaultThreadEnvMode: "local" as const, scripts: [own] };
  expect(await adopt({ file }, "My name for it")).toEqual({
    claimed: 1,
    updated: [{ scripts: [expect.objectContaining({ command: "own setup" })] }],
  });
  // With a default kept, no later start would look at the folder again.
  expect(await adopt({ saves: false })).toMatchObject({ claimed: 0 });
  expect(await adopt({ file: undefined })).toEqual({ claimed: 0, updated: [] });
  expect(await adopt({ scopes: false })).toEqual({ claimed: 0, updated: [] });
});

it("offers no Project whose code is still on its way", () => {
  // A folder names its repository only once the clone is done.
  const cloning = { environmentId: LINUX, id: ProjectId.make("clone-1"), repositoryIdentity: null };
  const app = project([checkout(cloning.id)]);
  expect(projectsWithoutCode([app], [cloning as EnvironmentProject])).toEqual([]);
  expect(projectsWithoutCode([app], [])).toEqual([app]);
});

it("a changed setup command reaches the folder a Project has, unless somebody changed it there", async () => {
  const folder = (scripts: ReadonlyArray<ProjectScript>) =>
    ({
      environmentId: LINUX,
      id: ProjectId.make("mine"),
      title: "App",
      workspaceRoot: "/home/me/name",
      scripts,
      repositoryIdentity: { canonicalKey: "github.com/owner/name" },
    }) as EnvironmentProject;
  const app = (command: string) => ({
    ...project([checkout(ProjectId.make("mine"))]),
    setup: command,
  });
  /** Every step of it is a promise that is settled already. */
  const settled = async () => {
    for (let step = 0; step < 20; step += 1) await Promise.resolve();
  };
  const give = async (
    command: string,
    scripts: ReadonlyArray<ProjectScript>,
    input: Parameters<typeof setup>[0] = {},
  ) => {
    const { adoptFoundCheckouts, updated } = setup({ ...input, folders: [folder(scripts)] });
    adoptFoundCheckouts([app(command)]);
    adoptFoundCheckouts([app(command)]);
    await settled();
    return updated as Array<{ scripts: ReadonlyArray<ProjectScript> }>;
  };

  // None yet, then another one, then none again. Each is saved once.
  const [first] = await give("make setup", []);
  expect(first!.scripts).toMatchObject([{ command: "make setup", runOnWorktreeCreate: true }]);
  expect(await give("make setup", first!.scripts)).toEqual([]);
  expect(await give("make all", first!.scripts)).toMatchObject([
    { scripts: [{ command: "make all" }] },
  ]);
  expect(await give("", first!.scripts)).toEqual([{ scripts: [] }]);

  const mine = first!.scripts.map((script) => ({ ...script, command: "my setup" }));
  expect(await give("make all", mine)).toEqual([]);
  const file = { scripts: [{ name: "Own", command: "own setup", runOnWorktreeCreate: true }] };
  expect(await give("make all", first!.scripts, { file })).toMatchObject([
    { scripts: [{ command: "own setup" }] },
  ]);
  expect(await give("make all", first!.scripts, { scopes: false })).toEqual([]);

  // In an app that stays open: back to an earlier command, and a setup somebody only deleted.
  const folders = [folder([])];
  const open = setup({ folders });
  const given = open.updated as Array<{ scripts: ReadonlyArray<ProjectScript> }>;
  const see = async (command: string) => {
    open.adoptFoundCheckouts([app(command)]);
    await settled();
    folders[0] = folder(given.at(-1)!.scripts);
    open.adoptFoundCheckouts([app(command)]);
    await settled();
  };
  for (const command of ["make one", "make two", "make one", "make two"]) await see(command);
  folders[0] = folder([]);
  await see("make two");
  expect(given.map(({ scripts }) => scripts[0]?.command)).toEqual([
    "make one",
    "make two",
    "make one",
    "make two",
    "make two",
  ]);
});
