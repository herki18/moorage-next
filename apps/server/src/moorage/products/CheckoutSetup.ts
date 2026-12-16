import {
  CHECKOUT_SETUP_COMMAND_MAX_LENGTH,
  CHECKOUT_SETUP_OUTPUT_LINE_MAX_LENGTH,
  CHECKOUT_SETUP_OUTPUT_LINES,
  type CheckoutSetupSnapshot,
  type ProjectId,
  type ProjectScript,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProjectSetupScriptRunner from "../../project/ProjectSetupScriptRunner.ts";
import * as T3ProjectFileLoader from "../../project/T3ProjectFileLoader.ts";
import { cutGraphemes } from "../../project/WorktreeSetupTracker.ts";
import * as TerminalManager from "../../terminal/Manager.ts";

export interface CheckoutSetupStarted {
  readonly command: string;
  /** Ends when the command does; null exit code means its shell went away first. */
  readonly completion: Effect.Effect<{ readonly exitCode: number | null }>;
}

/** How a clone asks for setup in its new checkout; null when there is nothing to run. */
export type CheckoutSetupHook = (input: {
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly onOutputLine: (line: string) => Effect.Effect<void>;
}) => Effect.Effect<
  CheckoutSetupStarted | null,
  ProjectSetupScriptRunner.ProjectSetupScriptRunnerError
>;

/**
 * Runs setup once in a new checkout (a clone, later a worktree): the repository's own t3.json
 * worktree setup script when it has one, otherwise the Project's setup command.
 */
export class CheckoutSetup extends Context.Service<
  CheckoutSetup,
  {
    readonly start: (input: {
      /** The T3 project the checkout is; its setup terminal is kept under it. */
      readonly projectId: ProjectId;
      readonly checkoutPath: string;
      readonly command: string | null;
      readonly onOutputLine: (line: string) => Effect.Effect<void>;
    }) => Effect.Effect<
      CheckoutSetupStarted | null,
      ProjectSetupScriptRunner.ProjectSetupScriptRunnerError
    >;
  }
>()("t3/moorage/products/CheckoutSetup") {}

const make = Effect.gen(function* () {
  const runner = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
  const projectFiles = yield* T3ProjectFileLoader.T3ProjectFileLoader;
  const terminals = yield* TerminalManager.TerminalManager;

  const start: CheckoutSetup["Service"]["start"] = Effect.fn("CheckoutSetup.start")(
    function* (input) {
      const file = yield* projectFiles.load(input.checkoutPath);
      const own = Option.getOrUndefined(file)?.scripts?.find(
        (script) => script.runOnWorktreeCreate === true,
      );
      const script: ProjectScript | null = own
        ? {
            id: "setup",
            name: own.name,
            command: own.command,
            icon: own.icon ?? "configure",
            runOnWorktreeCreate: true,
          }
        : input.command
          ? {
              id: "setup",
              name: "Setup",
              command: input.command,
              icon: "configure",
              runOnWorktreeCreate: true,
            }
          : null;
      if (script === null) return null;
      // No thread owns a fresh checkout; its setup shell is kept apart under the project.
      const threadId = `checkout-setup-${input.projectId}`;
      const run = yield* runner.runForThread({
        threadId,
        worktreePath: input.checkoutPath,
        project: { id: input.projectId, workspaceRoot: input.checkoutPath, scripts: [] },
        script,
        observeCompletion: { onOutputLine: input.onOutputLine },
      });
      if (run.status !== "started" || !run.completion) return null;
      return {
        command: script.command,
        // Its output was shown here; nobody can open the shell, so it never outlives the command.
        completion: run.completion.pipe(
          Effect.ensuring(
            terminals.close({ threadId, terminalId: run.terminalId }).pipe(Effect.ignore),
          ),
        ),
      };
    },
  );

  return CheckoutSetup.of({ start });
});

export const layer = Layer.effect(CheckoutSetup, make);

type SetupChange = (setup: CheckoutSetupSnapshot | undefined) => CheckoutSetupSnapshot | undefined;

const clamp = (text: string, maxLength: number) =>
  text.length <= maxLength ? text : `${cutGraphemes(text, maxLength - 1)}…`;

/**
 * Starts setup and records what it does through `update`, the snapshot a client watches. A setup
 * that fails says so; it never undoes the checkout.
 */
export const runCheckoutSetup = Effect.fn("CheckoutSetup.track")(function* (
  start: (onOutputLine: (line: string) => Effect.Effect<void>) => ReturnType<CheckoutSetupHook>,
  update: (change: SetupChange) => Effect.Effect<void>,
) {
  // Output arrives line by line; tracing each would bury the run's own span.
  const onOutputLine = Effect.fnUntraced(function* (line: string) {
    yield* update(
      (setup) =>
        setup && {
          ...setup,
          output: [...setup.output, clamp(line, CHECKOUT_SETUP_OUTPUT_LINE_MAX_LENGTH)].slice(
            -CHECKOUT_SETUP_OUTPUT_LINES,
          ),
        },
    );
  });
  yield* Effect.gen(function* () {
    const started = yield* start(onOutputLine);
    if (started === null) return;
    yield* update(() => ({
      phase: "running",
      command: clamp(started.command, CHECKOUT_SETUP_COMMAND_MAX_LENGTH),
      output: [],
      exitCode: null,
      error: null,
    }));
    const { exitCode } = yield* started.completion;
    yield* update(
      (setup) => setup && { ...setup, phase: exitCode === 0 ? "done" : "failed", exitCode },
    );
  }).pipe(
    Effect.onInterrupt(() => update((setup) => setup && { ...setup, phase: "cancelled" })),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : update((setup) => ({
            phase: "failed",
            command: setup?.command ?? "",
            output: setup?.output ?? [],
            exitCode: null,
            error: clamp(
              (() => {
                const error = Cause.squash(cause);
                return error instanceof Error ? error.message : "Setup could not run.";
              })(),
              CHECKOUT_SETUP_COMMAND_MAX_LENGTH,
            ),
          })),
    ),
  );
});
