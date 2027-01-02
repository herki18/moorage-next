import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** The agent something is done for, as its own server found it. Never a person. */
export const AskingAgent = Schema.Struct({
  ...MoorageWorkActor.fields,
  type: Schema.Literal("agent"),
  thread: Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId }),
});
export type AskingAgent = typeof AskingAgent.Type;

/** What the main server answers another one. */
export const MainServerAnswer = Schema.Struct({
  /**
   * `unsure`: this request began before, and nobody can say whether it saved anything. `unknown`:
   * this version has nothing like it. Only an answer can say that, as an error arrives as its text.
   */
  outcome: Schema.Literals(["done", "refused", "unsure", "unknown"]),
  /** The result or the error, encoded with the schemas of what was asked for. */
  value: Schema.optional(Schema.Unknown),
});
export type MainServerAnswer = typeof MainServerAnswer.Type;

/** What a linked server may ask for by its name. */
export interface ServedRemotely {
  readonly name: string;
  /** Saves something, so the same request must not run twice. */
  readonly writes: boolean;
  /** `run` for another server. */
  readonly answer: (input: unknown, from: AskingAgent) => Effect.Effect<MainServerAnswer>;
}

/**
 * What the main server does for an agent, wherever that one runs. The input holds all that only the
 * agent's own server knows, such as its thread's repositories or the words a person typed there:
 * `run` must ask for nothing of a thread.
 */
export interface Served<in Input, out Success, out Failure> extends ServedRemotely {
  readonly run: (input: Input, from: AskingAgent) => Effect.Effect<Success, Failure>;
  /** The two ends of `answer` on the agent's own server, for one that is done or refused. */
  readonly encodeInput: (input: Input) => Effect.Effect<unknown>;
  readonly readAnswer: (
    answer: MainServerAnswer,
    /** For an answer in another shape than this version reads. */
    notUnderstood: OrchestratorMcpFailure,
  ) => Effect.Effect<Success, Failure | OrchestratorMcpFailure>;
}

/** The schemas travel between versions, so a change to one must stay readable for both. */
export const served = <Input, Success, Failure>({
  input,
  success,
  failure,
  ...definition
}: {
  readonly name: string;
  readonly input: Schema.Codec<Input, unknown>;
  readonly success: Schema.Codec<Success, unknown>;
  readonly failure: Schema.Codec<Failure, unknown>;
  readonly writes: boolean;
  readonly run: (input: Input, from: AskingAgent) => Effect.Effect<Success, Failure>;
}): Served<Input, Success, Failure> => {
  const decodeInput = Schema.decodeUnknownEffect(input);
  const encodeInput = Schema.encodeEffect(input);
  const decodeSuccess = Schema.decodeUnknownEffect(success);
  const encodeSuccess = Schema.encodeEffect(success);
  const decodeFailure = Schema.decodeUnknownEffect(failure);
  const encodeFailure = Schema.encodeEffect(failure);
  return {
    ...definition,
    encodeInput: (value) => Effect.orDie(encodeInput(value)),
    answer: (sent, from) =>
      decodeInput(sent).pipe(
        Effect.matchEffect({
          onFailure: (cause) =>
            Effect.logWarning("A linked server's request was not understood", {
              operation: definition.name,
              cause,
            }).pipe(Effect.as({ outcome: "unknown" as const })),
          onSuccess: (decoded) =>
            definition.run(decoded, from).pipe(
              Effect.matchEffect({
                onSuccess: (value) =>
                  Effect.map(encodeSuccess(value), (encoded) => ({
                    outcome: "done" as const,
                    value: encoded,
                  })),
                onFailure: (error) =>
                  Effect.map(encodeFailure(error), (encoded) => ({
                    outcome: "refused" as const,
                    value: encoded,
                  })),
              }),
              Effect.orDie,
            ),
        }),
      ),
    readAnswer: ({ outcome, value }, notUnderstood) => {
      const unread = (cause: unknown) =>
        Effect.logWarning("The main server's answer was not understood", {
          operation: definition.name,
          cause,
        }).pipe(Effect.andThen(Effect.fail(notUnderstood)));
      return outcome === "refused"
        ? decodeFailure(value).pipe(Effect.catch(unread), Effect.flatMap(Effect.fail))
        : decodeSuccess(value).pipe(Effect.catch(unread));
    },
  };
};
