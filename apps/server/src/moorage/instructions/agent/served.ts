import { NonNegativeInt, PositiveInt } from "@t3tools/contracts/baseSchemas";
import {
  type MoorageInstructionsOwner,
  MoorageInstructionsSuggestionGoneError,
} from "@t3tools/contracts/moorageInstructions";
import { MoorageProductsUnavailableError } from "@t3tools/contracts/moorageProducts";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { hidesCharacters } from "@t3tools/shared/moorageVisibleText";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { type AskingAgent, served } from "../../mainServer/Served.ts";
import * as InstructionStore from "../../products/InstructionStore.ts";
import { ownersInOrder } from "../ThreadInstructions.ts";
import {
  InstructionsNotOfThreadError,
  InstructionsOutdatedError,
  InstructionsToolkit,
} from "./tools.ts";

const {
  instructions_read: readTool,
  instructions_suggest: suggestTool,
  instructions_decide: decideTool,
} = InstructionsToolkit.tools;
const { kind, slug, decision } = decideTool.parametersSchema.fields;

const WAITS_FOR_A_YES =
  "Waits for the person. Say in your reply what would change and ask whether to approve it, not with a question tool. When they answer yes or no here, pass that on with instructions_decide. Until then, follow the instructions as they are.";
/** In a chat nobody would see them. The windows an app shows a suggestion in make them visible. */
const WAITS_FOR_A_CLICK =
  "It has hidden characters, so only the person can approve it: with “Look at it” above the message box of this chat, or in Settings > Products. Tell them so. Until then, follow the instructions as they are.";

/** The repositories of the agent's thread, which its own server finds by the thread's folders. */
const OfThread = { repositories: Schema.Array(Schema.String) };

/** The instruction tools as the main server answers them. */
export const instructionsServed = Effect.gen(function* () {
  const store = yield* Effect.serviceOption(InstructionStore.InstructionStore);

  const opened = Effect.gen(function* () {
    if (Option.isNone(store))
      return yield* new MoorageProductsUnavailableError({ operation: "open" });
    return store.value;
  });

  /** The store, and what the thread's Product and Projects say now. */
  const here = Effect.fnUntraced(function* (repositories: ReadonlyArray<string>) {
    const kept = yield* opened;
    const found = yield* Effect.forEach(repositories, kept.ownersOf);
    return { owners: ownersInOrder(found.flat()), store: kept };
  });

  /** What the agent's thread suggested for them, while it waits. */
  const waitingFor = Effect.fn("InstructionsTools.waitingFor")(function* (
    input: MoorageInstructionsOwner & { readonly decision: "approve" | "reject" },
    from: AskingAgent,
  ) {
    const kept = yield* opened;
    const { suggestions } = yield* kept.get({ kind: input.kind, slug: input.slug });
    const own = suggestions.find(
      ({ by }) =>
        by.thread?.threadId === from.thread.threadId &&
        by.thread.environmentId === from.thread.environmentId,
    );
    if (own === undefined)
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `This thread has no suggestion for ${input.slug} that waits. What another thread suggested, the person decides on there or in Settings > Products.`,
      });
    if (input.decision === "approve" && hidesCharacters(own.text))
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: WAITS_FOR_A_CLICK,
      });
    return { kept, own };
  });

  return {
    read: served({
      name: "instructions_read",
      input: Schema.Struct(OfThread),
      success: readTool.successSchema,
      failure: readTool.failureSchema,
      writes: false,
      run: Effect.fnUntraced(function* ({ repositories }) {
        const { owners } = yield* here(repositories);
        return {
          instructions: owners.map(({ kind, slug, name, version, text }) => ({
            kind,
            slug,
            name,
            version,
            text,
          })),
          ...(owners.length > 0
            ? {}
            : {
                note: "This thread's repository is no Project in Moorage Next, so it has no instructions and none can be suggested. Tell the person; they can add it in Settings > Products.",
              }),
        };
      }),
    }),
    suggest: served({
      name: "instructions_suggest",
      input: Schema.Struct({ ...suggestTool.parametersSchema.fields, ...OfThread }),
      success: suggestTool.successSchema,
      failure: suggestTool.failureSchema,
      writes: true,
      run: Effect.fnUntraced(function* ({ repositories, kind, slug, version, text, reason }, from) {
        const { owners, store: kept } = yield* here(repositories);
        const owner = owners.find((entry) => entry.kind === kind && entry.slug === slug);
        if (owner === undefined) return yield* new InstructionsNotOfThreadError({ slug });
        const suggestion = yield* kept
          .suggest(
            {
              owner: { kind, slug },
              text,
              reason,
              base: version,
              threadId: from.thread.threadId,
            },
            from,
          )
          .pipe(
            Effect.catchTags({
              MoorageInstructionsChangedError: ({ version: newest }) =>
                Effect.fail(new InstructionsOutdatedError({ version: newest })),
            }),
          );
        return {
          message:
            suggestion === null
              ? "They say this already, so nothing was suggested."
              : hidesCharacters(suggestion.text)
                ? WAITS_FOR_A_CLICK
                : WAITS_FOR_A_YES,
        };
      }),
    }),
    /** What waits and for how long, or why it can't be decided here. */
    waiting: served({
      name: "instructions_waiting",
      input: Schema.Struct({ kind, slug, decision }),
      success: Schema.Struct({ suggestion: PositiveInt, forMs: NonNegativeInt }),
      failure: decideTool.failureSchema,
      writes: false,
      run: Effect.fnUntraced(function* (input, from) {
        const { own } = yield* waitingFor(input, from);
        return {
          suggestion: own.id,
          forMs: Math.max(0, (yield* Clock.currentTimeMillis) - own.at),
        };
      }),
    }),
    /** Only after the agent's own server found the person's words. */
    decide: served({
      name: "instructions_decide",
      input: Schema.Struct({ kind, slug, decision, suggestion: PositiveInt }),
      success: decideTool.successSchema,
      failure: decideTool.failureSchema,
      writes: true,
      run: Effect.fnUntraced(function* ({ suggestion, ...input }, from) {
        const { kept, own } = yield* waitingFor(input, from);
        if (own.id !== suggestion)
          return yield* new MoorageInstructionsSuggestionGoneError({ suggestion });
        const { version } = yield* kept
          .decide({ suggestion, decision: input.decision, expectedVersion: own.base })
          .pipe(
            Effect.catchTags({
              MoorageInstructionsChangedError: ({ version: newest }) =>
                Effect.fail(new InstructionsOutdatedError({ version: newest })),
            }),
          );
        return {
          message:
            input.decision === "approve"
              ? `Approved as version ${version}. Threads get it with their next message.`
              : "The suggestion is gone. The instructions did not change.",
        };
      }),
    }),
  };
});
