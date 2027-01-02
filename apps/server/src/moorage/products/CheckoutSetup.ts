import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  CHECKOUT_SETUP_COMMAND_MAX_LENGTH,
  CHECKOUT_SETUP_OUTPUT_LINE_MAX_LENGTH,
  CHECKOUT_SETUP_OUTPUT_LINES,
  type CheckoutSetupSnapshot,
  moorageWorktreeSetup,
  withMoorageWorktreeSetup,
} from "@t3tools/contracts/moorageCheckout";
import type { ProjectScript } from "@t3tools/contracts/project";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

import * as ProjectSetupScriptRunner from "../../project/ProjectSetupScriptRunner.ts";
import * as T3ProjectFileLoader from "../../project/T3ProjectFileLoader.ts";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import * as TerminalManager from "../../terminal/Manager.ts";

export class CheckoutSetupNotPermittedError extends Schema.TaggedError<CheckoutSetupNotPermittedError>()(
  "CheckoutSetupNotPermittedError",
  {},
) {
  override get message(): string {
    return "Setup did not run: this session may not run commands on this computer.";
  }
}

export type CheckoutSetupError =
  | ProjectSetupScriptRunner.ProjectSetupScriptRunnerError
  | T3ProjectFileLoader.T3ProjectFileLoadError
  | CheckoutSetupNotPermittedError;

export interface CheckoutSetupStarted {
  readonly command: string;
  /** Ends when the command does; null exit code means its shell went away first. */
  readonly completion: Effect.Effect<{ readonly exitCode: number | null }>;
  /** Closes the setup's terminal; nobody can open it, so it never outlives the run. */
  readonly close: Effect.Effect<void>;
}

/** How a clone asks for setup in its new checkout; null when there is nothing to run. */
export type CheckoutSetupHook = (input: {
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  /** The Project's setup command; the repository's t3.json setup script wins over it. */
  readonly command: string | null;
  readonly onOutputLine: (line: string) => Effect.Effect<void>;
}) => Effect.Effect<CheckoutSetupStarted | null, CheckoutSetupError>;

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
      /** Asked again right before the command is written; false runs nothing. */
      readonly canWriteCommand: Effect.Effect<boolean>;
    }) => Effect.Effect<CheckoutSetupStarted | null, CheckoutSetupError>;
    /**
     * The scripts that give a Project's checkout its worktree setup, read from the checkout's own
     * t3.json; null when they stay as they are. Fails when that file could not be read in time.
     * Plain T3 Code projects never come here.
     */
    readonly worktreeScripts: (input: {
      readonly checkoutPath: string;
      readonly scripts: ReadonlyArray<ProjectScript>;
      readonly command: string | null;
    }) => Effect.Effect<
      ReadonlyArray<ProjectScript> | null,
      T3ProjectFileLoader.T3ProjectFileLoadError
    >;
  }
>()("t3/moorage/products/CheckoutSetup") {}

const make = Effect.gen(function* () {
  const runner = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
  const projectFiles = yield* T3ProjectFileLoader.T3ProjectFileLoader;
  const terminals = yield* TerminalManager.TerminalManager;

  const start: CheckoutSetup["Service"]["start"] = Effect.fn("CheckoutSetup.start")(
    function* (input) {
      const script = moorageWorktreeSetup(
        Option.getOrNull(yield* projectFiles.load(input.checkoutPath)),
        input.command,
      );
      if (script === null) return null;
      if (!(yield* input.canWriteCommand)) return yield* new CheckoutSetupNotPermittedError();
      // No thread owns a fresh checkout; its setup shell is kept apart under the project.
      const threadId = `checkout-setup-${input.projectId}`;
      const run = yield* runner.runForThread({
        threadId,
        worktreePath: input.checkoutPath,
        project: { id: input.projectId, workspaceRoot: input.checkoutPath, scripts: [] },
        script,
        canWriteCommand: input.canWriteCommand,
        observeCompletion: { onOutputLine: input.onOutputLine },
      });
      if (run.status !== "started") return null;
      const closeTerminal = terminals
        .close({ threadId, terminalId: run.terminalId })
        .pipe(Effect.ignore);
      const completion = run.completion;
      if (!completion) {
        yield* closeTerminal;
        return null;
      }
      // Awaiting completion after the close drops its terminal listener even when it never ran.
      const close = closeTerminal.pipe(
        Effect.andThen(completion.pipe(Effect.timeoutOption("1 second"), Effect.ignore)),
      );
      return { command: script.command, completion, close };
    },
  );

  const worktreeScripts: CheckoutSetup["Service"]["worktreeScripts"] = Effect.fn(
    "CheckoutSetup.worktreeScripts",
  )(function* (input) {
    const file = Option.getOrNull(yield* projectFiles.load(input.checkoutPath));
    return withMoorageWorktreeSetup(input.scripts, moorageWorktreeSetup(file, input.command));
  });

  return CheckoutSetup.of({ start, worktreeScripts });
});

export const layer = Layer.effect(CheckoutSetup, make);

// Each publish sends every clone to every client, so a chatty install is shown a few times a second.
const OUTPUT_PUBLISH_EVERY = "200 millis";

const clamp = (text: string, maxLength: number) =>
  text.length <= maxLength ? text : `${graphemePrefix(text, maxLength - 1)}…`;

const failureText = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return clamp(
    error instanceof Error ? error.message : "Setup could not run.",
    CHECKOUT_SETUP_COMMAND_MAX_LENGTH,
  );
};

/**
 * Starts setup and records what it does through `show`, the snapshot a client watches. A setup
 * that fails says so; it never undoes the checkout.
 */
export const runCheckoutSetup = Effect.fn("CheckoutSetup.track")(function* (
  start: (
    onOutputLine: (line: string) => Effect.Effect<void>,
  ) => Effect.Effect<CheckoutSetupStarted | null, CheckoutSetupError>,
  show: (setup: CheckoutSetupSnapshot) => Effect.Effect<void>,
) {
  // Lines can arrive before `start` returns (PowerShell is written at once); they wait here.
  let output: ReadonlyArray<string> = [];
  let shown: CheckoutSetupSnapshot | null = null;
  const set = (next: CheckoutSetupSnapshot) =>
    Effect.suspend(() => {
      shown = next;
      return show(next);
    });
  const outputChanged = yield* Queue.sliding<void>(1);
  // Called once per printed line; tracing each would bury the run's own span.
  const onOutputLine = Effect.fnUntraced(function* (line: string) {
    output = [...output, clamp(line, CHECKOUT_SETUP_OUTPUT_LINE_MAX_LENGTH)].slice(
      -CHECKOUT_SETUP_OUTPUT_LINES,
    );
    yield* Queue.offer(outputChanged, undefined);
  });
  const publishOutput = Queue.take(outputChanged).pipe(
    Effect.andThen(Effect.sleep(OUTPUT_PUBLISH_EVERY)),
    Effect.andThen(
      Effect.suspend(() =>
        shown === null || shown.output === output ? Effect.void : set({ ...shown, output }),
      ),
    ),
    Effect.forever,
  );

  yield* Effect.acquireUseRelease(
    // Opening the terminal is not cut short, so whatever opened it is always closed below.
    start(onOutputLine),
    (started) =>
      started === null
        ? Effect.void
        : Effect.gen(function* () {
            yield* set({
              phase: "running",
              command: clamp(started.command, CHECKOUT_SETUP_COMMAND_MAX_LENGTH),
              output,
              exitCode: null,
              error: null,
            });
            yield* Effect.forkScoped(publishOutput);
            const { exitCode } = yield* started.completion;
            yield* Effect.suspend(() =>
              set({
                ...shown!,
                output,
                phase: exitCode === 0 ? "done" : "failed",
                exitCode,
              }),
            );
          }).pipe(Effect.scoped),
    (started) => started?.close ?? Effect.void,
  ).pipe(
    Effect.onInterrupt(() =>
      Effect.suspend(() =>
        shown === null ? Effect.void : set({ ...shown, output, phase: "cancelled" }),
      ),
    ),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.suspend(() =>
            set({
              phase: "failed",
              command: shown?.command ?? "",
              output,
              exitCode: null,
              error: failureText(cause),
            }),
          ),
    ),
  );
});
