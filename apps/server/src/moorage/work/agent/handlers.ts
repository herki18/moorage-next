import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import { makeCallingAgent } from "../../callingAgent.ts";
import { makeAskMainServer } from "../../mainServer/askMainServer.ts";
import type { Served } from "../../mainServer/Served.ts";
import { makePassedWords } from "./passedWords.ts";
import { workServed } from "./served.ts";
import { WorkToolkit } from "./tools.ts";

/** A Proposed item keeps no landings, so work on it would not show. */
const PROPOSED_NEXT =
  "Nobody accepted this item yet. If the person asked you to build it, accept it with work_decide and their words; if not, ask them before you build. It takes landings only once it is accepted.";
const HELPER_PROPOSED_NEXT =
  "Nobody accepted this item yet, and it takes landings only once it is accepted. If your task quotes the person's own words for it, accept it with work_decide and that sentence. If not, do your task and say in your result that the item waits for the person's yes.";

const make = Effect.gen(function* () {
  const ask = yield* makeAskMainServer;
  const main = yield* workServed;
  const caller = yield* makeCallingAgent("Work");
  const passedWords = yield* makePassedWords;

  const agent = Effect.fn("WorkTools.agent")(function* () {
    yield* McpInvocationContext.requireMcpCapability("work");
    return yield* caller();
  });

  /** For a tool whose every parameter goes to the main server as it is. */
  const asks =
    <I, A, E>(tool: Served<I, A, E>) =>
    (input: I) =>
      Effect.flatMap(agent(), ({ actor }) => ask(tool, input, actor));

  /** For a decision: the words are checked here, where the person typed them. */
  const decides =
    <I extends { readonly words?: string | undefined }, A, E>(
      tool: Served<I & { readonly note?: string | undefined }, A, E>,
    ) =>
    (input: I) =>
      Effect.gen(function* () {
        const calling = yield* agent();
        const note = yield* passedWords(calling, input.words);
        return yield* ask(tool, { ...input, note }, calling.actor);
      });

  return {
    work_list: McpToolAccess.reads(asks(main.list)),
    work_read: McpToolAccess.reads(asks(main.read)),
    work_file: McpToolAccess.writesWithCapability(asks(main.file)),
    work_update: McpToolAccess.writesWithCapability(asks(main.update)),
    work_decide: McpToolAccess.writesWithCapability(decides(main.decide)),
    work_mark_done: McpToolAccess.writesWithCapability(decides(main.markDone)),
    work_send_back: McpToolAccess.writesWithCapability(decides(main.sendBack)),
    work_note: McpToolAccess.writesWithCapability(asks(main.note)),
    work_record_landing: McpToolAccess.writesWithCapability(asks(main.recordLanding)),
    work_link_pull_request: McpToolAccess.writesWithCapability(asks(main.linkPullRequest)),
    work_attach: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        const { actor, helper } = yield* agent();
        const attached = yield* ask(main.attach, input, actor);
        return {
          ...attached,
          ...(attached.state === "proposed"
            ? { next: helper ? HELPER_PROPOSED_NEXT : PROPOSED_NEXT }
            : {}),
        };
      }),
    ),
  } satisfies McpToolAccess.Handlers<typeof WorkToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(WorkToolkit, make);
