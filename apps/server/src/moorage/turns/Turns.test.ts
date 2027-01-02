// oxlint-disable effecttsgo/node-builtin-import -- needs a running process with a name and files of its own.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { AuthOrchestrationReadScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { TurnsPage, TurnsPageUpdate } from "@t3tools/contracts/moorageTurns";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { AgentScope, type AgentMemoryKill } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ProjectEnrichmentService from "../../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { makeTurnRpcHandlers } from "./turnRpc.ts";
import * as Turns from "./Turns.ts";

const SECRET = "--token=hunter2";
const clones = ["one", "two"].map((name) => ({
  id: ProjectId.make(name),
  title: "Amber",
  identity: { canonicalKey: "example.com/herki/amber" },
}));
const lonely = { id: ProjectId.make("lonely"), title: "Notes", identity: null };

const platform = HostProcess.Platform.defaultValue();
const isWindows = platform === "win32";

/** A computer with a line of its own, and a `turn` that only has the name. */
const setup = Effect.fnUntraced(function* (
  options: {
    readonly hasTurn?: boolean;
    readonly cannotWatch?: boolean;
    readonly isLocked?: boolean;
  } = {},
) {
  const root = yield* Effect.acquireRelease(
    Effect.promise(async () =>
      NodeFSP.realpath(await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "turns-"))),
    ),
    (folder) =>
      Effect.promise(() =>
        NodeFSP.rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
      ),
  );
  const home = NodePath.join(root, "home");
  const turn = NodePath.join(root, isWindows ? "turn.exe" : "turn");
  const folderOf = (project: string) => NodePath.join(root, project);
  yield* Effect.promise(async () => {
    await NodeFSP.mkdir(NodePath.join(home, "commands"), { recursive: true });
    // Each a repository: the folder for temporary files may be within somebody's own.
    for (const { id } of [...clones, lonely])
      await NodeFSP.mkdir(NodePath.join(folderOf(id), ".git"), { recursive: true });
    if (isWindows) await NodeFSP.copyFile(process.execPath, turn);
    // The system names a script's process after the script.
    else await NodeFSP.writeFile(turn, "#!/bin/sh\nread -r _\n", { mode: 0o755 });
  });
  const put = (id: string, entry: object) =>
    Effect.promise(() =>
      NodeFSP.writeFile(
        NodePath.join(home, "commands", `${id}.json`),
        JSON.stringify({
          version: 1,
          id,
          kind: "typecheck",
          project: folderOf("two"),
          folder: folderOf("two"),
          thread: "thread-1",
          command: `node ${SECRET}`,
          place: id,
          asked: 100,
          ...entry,
        }),
      ),
    );
  const startTurn = Effect.acquireRelease(
    Effect.sync(() =>
      NodeChildProcess.spawn(turn, isWindows ? ["-e", "process.stdin.resume()"] : [], {
        stdio: "pipe",
      }),
    ),
    (child) => Effect.sync(() => child.kill("SIGKILL")),
  );

  const environment = {
    PATH: options.hasTurn === false ? home : root,
    TURN_HOME: home,
  };
  const changes = yield* PubSub.unbounded<ProjectEnrichmentService.ProjectEnrichmentChange>();
  const kills = yield* PubSub.unbounded<AgentMemoryKill>({ replay: 1 });
  const projects: Array<{
    readonly id: ProjectId;
    readonly title: string;
    readonly identity: { readonly canonicalKey: string } | null;
  }> = [...clones, lonely];
  let revision = 1;
  const setProjects = (next: ReadonlyArray<(typeof projects)[number]>) =>
    Effect.sync(() => {
      projects.splice(0, projects.length, ...next);
      revision += 1;
    });
  const layerFiles = options.cannotWatch
    ? Layer.effect(
        FileSystem.FileSystem,
        Effect.map(FileSystem.FileSystem, (fileSystem) => ({
          ...fileSystem,
          watch: () =>
            Stream.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "FileSystem",
                method: "watch",
                description: "ENOSPC: no watches left",
              }),
            ),
        })),
      ).pipe(Layer.provideMerge(NodeServices.layer))
    : NodeServices.layer;
  const layer = Turns.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ServerConfig.layerTest(root, NodePath.join(root, "server")),
        Layer.succeed(ProcessRunner.ProcessRunner, {} as ProcessRunner.ProcessRunner["Service"]),
        Layer.succeed(ProjectService.ProjectService, {
          topologyRevision: Effect.sync(() => revision),
          listShells: () =>
            Effect.succeed(
              projects.map(({ id, title }) => ({
                id,
                title,
                workspaceRoot: folderOf(id),
              })) as never,
            ),
        } as Partial<
          ProjectService.ProjectService["Service"]
        > as ProjectService.ProjectService["Service"]),
        Layer.succeed(ProjectEnrichmentService.ProjectEnrichmentService, {
          peek: (folder) =>
            Effect.succeed({
              repositoryIdentity: (projects.find(({ id }) => folder === folderOf(id))?.identity ??
                null) as never,
              repositoryIdentityResolved: true,
              faviconPath: null,
            }),
          subscribeChanges: PubSub.subscribe(changes),
        } as Partial<
          ProjectEnrichmentService.ProjectEnrichmentService["Service"]
        > as ProjectEnrichmentService.ProjectEnrichmentService["Service"]),
      ),
    ),
    Layer.provideMerge(
      options.isLocked
        ? ServerSettings.layerTest(
            { turnLimits: { total: 2, kinds: {}, folders: [] } },
            { organization: "Example", lockedSettings: ["turnLimits"] },
          )
        : ServerSettings.layerTest(),
    ),
    Layer.provideMerge(layerFiles),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HostProcess.Platform, platform),
        Layer.succeed(HostProcess.Environment, environment),
        // Without one there are no groups of other programs to look into.
        Layer.succeed(HostProcess.UserId, undefined),
        Layer.succeed(AgentScope, {
          ...AgentScope.defaultValue(),
          memoryKills: Stream.fromPubSub(kills),
        }),
      ),
    ),
  );
  const file = NodePath.join(home, "settings.json");
  const readFile = Effect.promise(async () => JSON.parse(await NodeFSP.readFile(file, "utf8")));
  const write = (limits: object | string) =>
    Effect.promise(() =>
      NodeFSP.writeFile(file, typeof limits === "string" ? limits : JSON.stringify(limits)),
    );
  return { layer, root, home, put, startTurn, file, readFile, write, folderOf, setProjects, kills };
});

/** The page as someone with these permissions sees it, once it is as awaited. */
const seePage = (
  scopes: Parameters<typeof makeTurnRpcHandlers>[0],
  until: (page: TurnsPage) => boolean,
) =>
  makeTurnRpcHandlers(scopes).pipe(
    Effect.flatMap((handlers) =>
      handlers[WS_METHODS.moorageTurnsPage]({}).pipe(
        Stream.scan(
          () => ({}) as TurnsPageUpdate,
          (page, update) => ({ ...page, ...update }),
        ),
        Stream.filter(
          (page): page is TurnsPage => page.status !== undefined && until(page as TurnsPage),
        ),
        Stream.runHead,
      ),
    ),
    Effect.flatMap(Effect.fromOption),
  );

describe.skipIf(platform !== "linux" && !isWindows)("Turns", () => {
  it.live("sends the whole command only to people who may stop it", () =>
    Effect.gen(function* () {
      const { layer, home, put, startTurn } = yield* setup();
      const child = yield* startTurn;
      yield* put("1-1", { pid: child.pid, started: 101 });
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          NodePath.join(home, "history.jsonl"),
          `{"version":1,"id":"0-1","kind":"x","project":"/gone/tool","thread":"thread-2","program":"tsc","ended":99,"waited":0,"took":3,"outOfMemory":false,"code":0,"how":"ok"}\n`,
        ),
      );
      yield* Effect.gen(function* () {
        const hasBoth = (page: TurnsPage) => page.commands.length === 1 && page.ended.length === 1;
        const owner = yield* seePage([AuthOrchestrationReadScope, AuthSettingsWriteScope], hasBoth);
        expect(owner.commands[0]).toMatchObject({
          command: `node ${SECRET}`,
          thread: "thread-1",
          project: "Amber",
        });
        const guest = yield* seePage([AuthOrchestrationReadScope], hasBoth);
        expect(guest.commands[0]).toMatchObject({
          program: "node",
          project: "Amber",
          kind: "typecheck",
        });
        expect(JSON.stringify(guest)).not.toMatch(/hunter2|thread-\d/);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("still has what was stopped hours ago, and then sends only what ends", () =>
    Effect.gen(function* () {
      const { layer, home } = yield* setup();
      const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      const history = NodePath.join(home, "history.jsonl");
      const line = (id: string, ended: number, change: object = {}) =>
        `${JSON.stringify({ version: 1, id, kind: "x", project: "/gone/tool", thread: "thread-2", program: "tsc", ended, waited: 0, took: 3, outOfMemory: false, code: 0, how: "ok", ...change })}\n`;
      const why = { code: "total-full", used: 4, allowed: 4, running: ["tool"] };
      const many = (name: string, count: number, change: object) =>
        Array.from({ length: count }, (_, at) => line(`${name}-${at}`, now - 100, change)).join("");
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          history,
          [
            line("old", now - 90_000, { how: "stopped" }),
            line("memory", now - 30_000, { how: "out-of-memory", outOfMemory: true, code: 137 }),
            line("waited", now - 20_000, { how: "gave-up", waited: 60, took: 0, why }),
            many("failed", 60, { how: "failed", code: 1 }),
            many("fine", 600, {}),
          ].join(""),
        ),
      );
      yield* Effect.gen(function* () {
        const handlers = yield* makeTurnRpcHandlers([AuthOrchestrationReadScope]);
        const first = yield* Deferred.make<void>();
        const updates = yield* handlers[WS_METHODS.moorageTurnsPage]({ takesChanges: true }).pipe(
          Stream.tap(({ ended }) =>
            ended === undefined ? Effect.void : Deferred.succeed(first, undefined),
          ),
          Stream.takeUntil(({ endedChanges }) => endedChanges !== undefined),
          Stream.runCollect,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.await(first);
        yield* Effect.promise(() => NodeFSP.appendFile(history, line("next", now)));
        const [whole, ...later] = yield* Fiber.join(updates);
        const kept = whole?.ended?.map(({ id }) => id) ?? [];
        expect(kept).toHaveLength(102);
        expect(kept).not.toContain("old");
        expect(whole?.ended?.slice(-2)).toMatchObject([
          { id: "waited", how: "gave-up", waited: 60, why },
          { id: "memory", outOfMemory: true },
        ]);
        expect(JSON.stringify(whole)).not.toContain("thread-2");
        const last = later.at(-1);
        expect(last).not.toHaveProperty("ended");
        expect(last?.endedChanges).toMatchObject({ added: [{ id: "next" }], gone: ["fine-550"] });

        const older = yield* seePage([AuthSettingsWriteScope], ({ ended }) => ended.length > 0);
        expect(older.ended).toHaveLength(50);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("never shows a command that is gone, whatever its file says", () =>
    Effect.gen(function* () {
      const { layer, home, put, startTurn } = yield* setup();
      const child = yield* startTurn;
      // Another program has the number of the second one by now.
      yield* put("1-1", { pid: child.pid, started: 101, group: "/no/such.scope" });
      yield* put("2-2", { pid: process.pid, started: 101, group: "/no/such.scope" });
      yield* put("3-3", { pid: process.pid });
      // Windows lets only some people make links.
      if (!isWindows) {
        yield* Effect.promise(() =>
          NodeFSP.symlink("/vanished", NodePath.join(home, "commands", "4-4.json")),
        );
      }
      yield* Effect.gen(function* () {
        const page = yield* seePage(
          [AuthSettingsWriteScope],
          ({ commands }) => commands.length > 0,
        );
        expect(page.commands.map(({ id }) => id)).toEqual(["1-1"]);
        // Its file stays: whoever killed it gave it no time to clear it away.
        child.kill("SIGKILL");
        yield* seePage([AuthSettingsWriteScope], ({ commands }) => commands.length === 0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("writes the limits of the settings for turn, for every clone of a project", () =>
    Effect.gen(function* () {
      const { layer, file, readFile, folderOf } = yield* setup();
      yield* Effect.promise(() => NodeFSP.writeFile(file, `{"total":4,"kinds":{"typecheck":2}}`));
      yield* Effect.gen(function* () {
        const turns = yield* Turns.Turns;
        // What was written by hand before is kept.
        yield* turns.setLimit({ project: null, kind: "build", count: 1 });
        yield* turns.setLimit({ project: ProjectId.make("two"), kind: "typecheck", count: 1 });
        yield* turns.setOff({ project: ProjectId.make("lonely"), off: true });
        expect(yield* readFile).toMatchObject({
          version: 1,
          total: 4,
          // With these `turn` counts a copy for the project of the agent that made it.
          known: { one: folderOf("one"), two: folderOf("two"), lonely: folderOf("lonely") },
          kinds: { typecheck: 2, build: 1 },
          projects: [
            { folders: [folderOf("one"), folderOf("two")], off: false, kinds: { typecheck: 1 } },
            { folders: [folderOf("lonely")], off: true },
          ],
        });

        yield* turns.setLimit({ project: ProjectId.make("one"), kind: "typecheck", count: null });
        yield* turns.setOff({ project: ProjectId.make("lonely"), off: false });
        expect(yield* readFile).toMatchObject({ projects: [] });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("leaves the limits alone that another server on the computer keeps", () =>
    Effect.gen(function* () {
      const { layer, home, file } = yield* setup();
      const others = JSON.stringify({ version: 1, writtenBy: home, total: 7 });
      yield* Effect.promise(() => NodeFSP.writeFile(file, others));
      yield* Effect.gen(function* () {
        const turns = yield* Turns.Turns;
        const refused = yield* Effect.flip(turns.setLimit({ project: null, kind: null, count: 1 }));
        expect(refused.reason).toBe("kept-elsewhere");
        const page = yield* seePage([AuthSettingsWriteScope], () => true);
        expect(page).toMatchObject({ limitsKeptBy: "other-server", total: 7 });
        expect(yield* Effect.promise(() => NodeFSP.readFile(file, "utf8"))).toBe(others);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live(
    "takes over a whole file it finds, also after an older version dropped the settings",
    () =>
      Effect.gen(function* () {
        const { layer, root, write, readFile, folderOf } = yield* setup();
        const stranger = NodePath.join(root, "no-project");
        yield* write({
          version: 1,
          // Of a server that is gone.
          writtenBy: NodePath.join(root, "gone"),
          total: 4,
          kinds: { typecheck: 2 },
          projects: [
            { folders: [folderOf("lonely")], off: true },
            { folders: [stranger], total: 1 },
          ],
        });
        yield* Effect.gen(function* () {
          const settings = yield* ServerSettings.ServerSettingsService;
          const everything = {
            total: 4,
            kinds: { typecheck: 2 },
            projects: [
              { folders: [folderOf("lonely")], off: true },
              { folders: [stranger], off: false, total: 1 },
            ],
          };
          const page = yield* seePage([AuthSettingsWriteScope], ({ total }) => total === 4);
          expect(page.projects.find(({ name }) => name === "Notes")?.off).toBe(true);
          expect(yield* readFile).toMatchObject(everything);

          yield* settings.updateSettings({
            turnLimits: null,
            projectSettingsOverrides: { [ProjectId.make("lonely")]: null },
          });
          yield* seePage([AuthSettingsWriteScope], ({ total }) => total === 4);
          const turns = yield* Turns.Turns;
          // Any change makes settings and file agree first.
          yield* turns.setLimit({ project: null, kind: "build", count: 1 });
          expect(yield* readFile).toMatchObject({
            ...everything,
            kinds: { typecheck: 2, build: 1 },
          });

          // What the owner takes away stays away.
          for (const kind of ["build", "typecheck", null])
            yield* turns.setLimit({ project: null, kind, count: null });
          yield* turns.setOff({ project: ProjectId.make("lonely"), off: false });
          expect(yield* readFile).toMatchObject({
            total: null,
            kinds: {},
            projects: [{ folders: [stranger] }],
          });
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped),
  );

  it.live("makes an edit by hand the setting, and leaves a file alone that can't be read", () =>
    Effect.gen(function* () {
      const { layer, file, write, readFile, folderOf } = yield* setup();
      yield* Effect.gen(function* () {
        const turns = yield* Turns.Turns;
        const lonely = ProjectId.make("lonely");
        yield* turns.setLimit({ project: null, kind: null, count: 3 });
        yield* turns.setOff({ project: lonely, off: true });
        const mine = yield* readFile;

        yield* write({ ...mine, total: 5, projects: [{ folders: [folderOf("two")], total: 1 }] });
        const page = yield* seePage([AuthSettingsWriteScope], ({ total }) => total === 5);
        expect(page.projects.map(({ name, off, total }) => [name, off, total])).toEqual([
          ["Amber", false, 1],
          ["Notes", false, null],
        ]);
        yield* turns.setLimit({ project: null, kind: "build", count: 1 });
        expect(yield* readFile).toMatchObject({ total: 5, kinds: { build: 1 } });

        const broken = `{"version":1,"total":5,`;
        yield* write(broken);
        const seen = yield* seePage([AuthSettingsWriteScope], (next) => next.limitsKeptBy !== null);
        expect(seen.limitsKeptBy).toBe("damaged");
        const refused = yield* Effect.flip(turns.setOff({ project: lonely, off: true }));
        expect(refused.reason).toBe("left-alone");
        expect(yield* Effect.promise(() => NodeFSP.readFile(file, "utf8"))).toBe(broken);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("keeps a project's limit for a clone when the original is removed", () =>
    Effect.gen(function* () {
      const { layer, readFile, folderOf, setProjects } = yield* setup();
      const [one, two] = clones;
      yield* setProjects([one!]);
      yield* Effect.gen(function* () {
        const turns = yield* Turns.Turns;
        yield* turns.setLimit({ project: one!.id, kind: null, count: 1 });
        yield* setProjects([one!, two!]);
        yield* turns.setLimit({ project: null, kind: null, count: 3 });
        yield* setProjects([two!]);
        yield* turns.setLimit({ project: null, kind: null, count: 4 });
        expect(yield* readFile).toMatchObject({
          projects: [{ folders: [folderOf("two")], total: 1 }],
        });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("has one switch for a project and its submodule, and says so", () =>
    Effect.gen(function* () {
      const { layer, readFile, folderOf, setProjects } = yield* setup();
      const [outer] = clones;
      const inner = {
        id: ProjectId.make("one/inner"),
        title: "Inner",
        identity: { canonicalKey: "example.com/others/inner" },
      };
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(NodePath.join(folderOf("one"), ".git", "modules", "inner"), {
          recursive: true,
        });
        await NodeFSP.mkdir(folderOf(inner.id));
        await NodeFSP.writeFile(
          NodePath.join(folderOf(inner.id), ".git"),
          "gitdir: ../.git/modules/inner\n",
        );
      });
      yield* setProjects([inner, outer!]);
      yield* Effect.gen(function* () {
        const turns = yield* Turns.Turns;
        yield* turns.setOff({ project: inner.id, off: true });
        expect(yield* readFile).toMatchObject({
          projects: [{ folders: [folderOf("one")], off: true }],
        });
        const page = yield* seePage(
          [AuthSettingsWriteScope],
          ({ projects }) => projects.length > 0,
        );
        expect(page.projects).toMatchObject([{ name: "Amber", submodules: ["Inner"], off: true }]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("follows the line without a watch, and tells folders with one name apart", () =>
    Effect.gen(function* () {
      const { layer, put, startTurn } = yield* setup({ cannotWatch: true });
      const child = yield* startTurn;
      yield* Effect.gen(function* () {
        const seen = yield* Effect.forkChild(
          seePage([AuthSettingsWriteScope], ({ commands }) => commands.length === 2),
          { startImmediately: true },
        );
        yield* seePage([AuthSettingsWriteScope], ({ commands }) => commands.length === 0);
        yield* put("1-1", { pid: child.pid, started: 101, project: "/a/tool" });
        yield* put("2-2", {
          pid: child.pid,
          project: "/b/tool",
          why: { code: "total-full", used: 1, allowed: 1, running: ["tool"] },
        });
        const page = yield* Fiber.join(seen);
        expect(page.commands.map(({ project }) => project)).toEqual(["tool (a)", "tool (b)"]);
        expect(page.commands[1]?.why?.running).toEqual(["tool (a)"]);
        expect(page.projects.filter(({ id }) => id === null)).toHaveLength(2);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("tells what was ended for memory also on a computer without turn", () =>
    Effect.gen(function* () {
      const { layer, kills } = yield* setup({ hasTurn: false });
      yield* Effect.gen(function* () {
        const seen = yield* Effect.forkChild(
          seePage([AuthOrchestrationReadScope], ({ memoryEnds }) => memoryEnds.length > 0),
          { startImmediately: true },
        );
        yield* PubSub.publish(kills, {
          unit: "t3code-claude-1.scope",
          agent: "claude",
          threadId: "thread-9",
          count: 1,
          total: 1,
          reached: "agent",
          limitBytes: 1024,
        });
        const page = yield* Fiber.join(seen);
        expect(page.status).toBe("not-installed");
        expect(page.memoryEnds).toMatchObject([{ agent: "claude", count: 1, limit: 1024 }]);
        expect(JSON.stringify(page)).not.toContain("thread-9");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("takes a folder written with a slash at its end for the same one", () =>
    Effect.gen(function* () {
      const { layer, put, startTurn, write, readFile } = yield* setup();
      const child = yield* startTurn;
      yield* put("1-1", { pid: child.pid, started: 101, project: "/a/tool" });
      yield* write({ version: 1, projects: [{ folders: ["/a/tool/"], total: 1 }] });
      yield* Effect.gen(function* () {
        const page = yield* seePage(
          [AuthSettingsWriteScope],
          ({ commands }) => commands.length > 0,
        );
        expect(page.projects.filter(({ id }) => id === null)).toMatchObject([
          { name: "tool", total: 1 },
        ]);
        expect(yield* readFile).toMatchObject({ projects: [{ folders: ["/a/tool"], total: 1 }] });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("limits the memory of all commands, in a file older servers then leave alone", () =>
    Effect.gen(function* () {
      const { layer, write, readFile } = yield* setup();
      yield* Effect.gen(function* () {
        const turns = yield* Turns.Turns;
        yield* turns.setMemory(8);
        const mine = yield* readFile;
        expect(mine).toMatchObject({ version: 2, memory: 8 });
        // An edit by hand counts as for the other limits.
        yield* write({ ...mine, memory: 9 });
        yield* seePage([AuthSettingsWriteScope], ({ memoryLimit }) => memoryLimit === 9);
        yield* turns.setLimit({ project: null, kind: null, count: 3 });
        expect(yield* readFile).toMatchObject({ version: 2, memory: 9, total: 3 });
        // An older version doesn't know this limit and drops it when it saves its settings.
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* settings.updateSettings({ turnLimits: { total: 3, kinds: {}, folders: [] } });
        yield* turns.setLimit({ project: null, kind: "build", count: 1 });
        expect(yield* readFile).toMatchObject({ memory: 9, kinds: { build: 1 } });
        yield* turns.setLimit({ project: null, kind: "build", count: null });
        yield* turns.setMemory(null);
        const last = yield* readFile;
        expect(last).toMatchObject({ version: 1, total: 3 });
        expect(last).not.toHaveProperty("memory");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("keeps an edit that is taken back", () =>
    Effect.gen(function* () {
      const { layer, file, write, readFile } = yield* setup();
      yield* Effect.gen(function* () {
        const turns = yield* Turns.Turns;
        yield* turns.setLimit({ project: null, kind: null, count: 3 });
        const before = yield* Effect.promise(() => NodeFSP.readFile(file, "utf8"));
        yield* write({ ...JSON.parse(before), total: 5 });
        yield* seePage([AuthSettingsWriteScope], ({ total }) => total === 5);
        // Whole, with the mark it had: as an editor saves it after an undo.
        yield* write(before);
        const page = yield* seePage([AuthSettingsWriteScope], () => true);
        expect(page.total).toBe(3);
        expect(yield* readFile).toMatchObject({ total: 3 });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("leaves a file alone that says what the page can't, and tells why", () =>
    Effect.gen(function* () {
      const { layer, file, write, readFile, folderOf } = yield* setup();
      const [one, two, lonely] = ["one", "two", "lonely"].map(folderOf);
      yield* Effect.gen(function* () {
        const turns = yield* Turns.Turns;
        yield* turns.setLimit({ project: null, kind: null, count: 3 });
        for (const [reason, limits] of [
          ["newer", { version: 3, total: 5, something: "new" }],
          ["shared-limit", { version: 1, projects: [{ folders: [one, lonely], total: 1 }] }],
          [
            "clones-differ",
            {
              version: 1,
              projects: [
                { folders: [one], total: 1 },
                { folders: [two], off: true },
              ],
            },
          ],
        ] as const) {
          const text = JSON.stringify(limits);
          yield* write(text);
          const page = yield* seePage(
            [AuthSettingsWriteScope],
            (next) => next.limitsKeptBy !== null,
          );
          expect(page.limitsKeptBy).toBe(reason);
          const refused = yield* Effect.flip(
            turns.setLimit({ project: null, kind: null, count: 1 }),
          );
          expect(refused.reason).toBe("left-alone");
          expect(yield* Effect.promise(() => NodeFSP.readFile(file, "utf8"))).toBe(text);
        }
        // An empty entry says nothing, and the same for several projects can be told one by one.
        yield* write({
          version: 1,
          projects: [{ folders: [one] }, { folders: [two, lonely], off: true }],
        });
        const page = yield* seePage([AuthSettingsWriteScope], (next) => next.limitsKeptBy === null);
        expect(page.projects.map(({ name, off }) => [name, off])).toEqual([
          ["Amber", true],
          ["Notes", true],
        ]);
        expect(yield* readFile).toMatchObject({ projects: [{ off: true }, { off: true }] });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("writes the limits an organization has set over an edit by hand", () =>
    Effect.gen(function* () {
      const { layer, write, readFile } = yield* setup({ isLocked: true });
      yield* write({ version: 1, total: 9 });
      yield* Effect.gen(function* () {
        const page = yield* seePage([AuthSettingsWriteScope], ({ total }) => total === 2);
        expect(page.limitsKeptBy).toBe(null);
        expect(yield* readFile).toMatchObject({ total: 2 });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );
});
