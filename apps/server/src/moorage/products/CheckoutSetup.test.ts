import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import * as ProjectSetupScriptRunner from "../../project/ProjectSetupScriptRunner.ts";
import * as T3ProjectFileLoader from "../../project/T3ProjectFileLoader.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import * as CheckoutSetup from "./CheckoutSetup.ts";

it.effect("runs the repository's t3.json setup script instead of the Project's command", () => {
  const ran: Array<string> = [];
  const layer = CheckoutSetup.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          T3ProjectFileLoader.T3ProjectFileLoader,
          T3ProjectFileLoader.T3ProjectFileLoader.of({
            load: () =>
              Effect.succeedSome({
                scripts: [
                  { name: "Lint", command: "vp lint" },
                  {
                    name: "Install",
                    command: "pnpm install",
                    runOnWorktreeCreate: true,
                    async: false,
                  },
                ],
              }),
          }),
        ),
        Layer.succeed(
          ProjectSetupScriptRunner.ProjectSetupScriptRunner,
          ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
            runForThread: (input) =>
              Effect.sync(() => {
                ran.push(input.script?.command ?? "");
                return {
                  status: "started" as const,
                  scriptId: "setup",
                  scriptName: "Install",
                  scriptCommand: input.script?.command ?? "",
                  terminalId: "setup",
                  cwd: input.worktreePath,
                  async: true,
                  completion: Effect.succeed({ exitCode: 0, durationMs: 1 }),
                };
              }),
          }),
        ),
        Layer.succeed(TerminalManager.TerminalManager, {
          close: () => Effect.void,
        } as unknown as TerminalManager.TerminalManager["Service"]),
      ),
    ),
  );
  return Effect.gen(function* () {
    const setup = yield* CheckoutSetup.CheckoutSetup;
    const started = yield* setup.start({
      projectId: ProjectId.make("project-1"),
      checkoutPath: "/code/github.com/o/n",
      command: "make setup",
      onOutputLine: () => Effect.void,
      canWriteCommand: Effect.succeed(true),
    });
    assert.strictEqual(started?.command, "pnpm install");
    assert.deepStrictEqual(ran, ["pnpm install"]);
    // The checkout's worktrees get the same script, waited for as t3.json asks.
    const lint = {
      id: "lint",
      name: "Lint",
      command: "vp lint",
      icon: "lint",
      runOnWorktreeCreate: false,
    } as const;
    const worktreeScripts = { checkoutPath: "/code/github.com/o/n", command: "make setup" };
    const [first, given] =
      (yield* setup.worktreeScripts({ ...worktreeScripts, scripts: [lint] })) ?? [];
    assert.deepStrictEqual(
      [first, given],
      [
        lint,
        {
          id: given!.id,
          name: "Install",
          command: "pnpm install",
          icon: "configure",
          runOnWorktreeCreate: true,
          async: false,
        },
      ],
    );
    // It is ours until a person changes it, also where the id does not say yet what was given.
    const install = { ...given!, id: "moorage-setup" };
    for (const [scripts, next] of [
      [[given!], null],
      [[install], [given!]],
      [[{ ...install, command: "my setup" }], null],
      [[{ ...given!, command: "my setup" }], null],
      [[{ ...given!, runOnWorktreeCreate: false }], null],
    ] as const)
      assert.deepStrictEqual(yield* setup.worktreeScripts({ ...worktreeScripts, scripts }), next);
    // A setup script of the person's own stays.
    assert.isNull(
      yield* setup.worktreeScripts({
        ...worktreeScripts,
        scripts: [{ ...lint, runOnWorktreeCreate: true }],
      }),
    );
  }).pipe(Effect.provide(layer));
});

it.effect("closes the setup terminal when it is stopped right after it opened", () =>
  Effect.gen(function* () {
    const opened = yield* Deferred.make<void>();
    const closed = yield* Deferred.make<void>();
    const run = yield* CheckoutSetup.runCheckoutSetup(
      (onOutputLine) =>
        onOutputLine("starting").pipe(
          Effect.andThen(Deferred.succeed(opened, undefined)),
          // Stopped while still opening: the terminal exists but nothing awaits it yet.
          Effect.andThen(Effect.yieldNow),
          Effect.as({
            command: "pnpm install",
            completion: Effect.never,
            close: Deferred.succeed(closed, undefined).pipe(Effect.asVoid),
          }),
        ),
      () => Effect.void,
    ).pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(opened);
    yield* Fiber.interrupt(run);
    assert.isTrue(yield* Deferred.isDone(closed));
  }),
);
