import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { assertNotLinked } from "../../mcp/linkOrigin.ts";
import { loadCaller } from "../../mcp/threadAccess.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import * as ReceivedCopies from "../copies/ReceivedCopies.ts";
import { keepsProducts } from "../products/home.ts";
import * as ChangeGate from "./ChangeGate.ts";
import { type AskingAgent, MainServerAnswer, type Served } from "./Served.ts";
import { MainServerToolkit } from "./tools.ts";

/** How long the main server may take, and then the wait before each new try after a lost reply. */
const ANSWER_WITHIN = Duration.seconds(15);
const AGAIN_AFTER = [Duration.seconds(1), Duration.seconds(3)];
/** More time for a large skill. */
const SLOWEST_BYTES_PER_SECOND = 50_000;

const JOB = "the main server for Work Items, skills and instructions";
const CARRY_ON =
  "Nothing was saved there. Carry on with your work, and say in your reply what was not recorded.";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isTransportFailure = PeerMcpClient.isPeerTransportFailure;

const failure = (code: "capability_denied" | "orchestration_error", message: string) =>
  new OrchestratorMcpFailure({ code, message });

const unsure = (label: string) =>
  failure(
    "orchestration_error",
    `${label}, ${JOB}, did not answer in time, so the change may have been saved there. Look before you try it again (a Work Item with work_read or work_list). If you can't tell, say in your reply that it is not certain.`,
  );

const unfit = (label: string) =>
  failure(
    "capability_denied",
    `${label}, ${JOB}, and this computer run versions of Moorage Next that don't fit together. Ask the person to update both. ${CARRY_ON}`,
  );

/** Whether the request can have arrived although no reply did. */
const mayHaveArrived = ({ loss }: PeerMcpClient.PeerTransportFailure) =>
  loss.kind === "replyLost" || (loss.kind === "gateway" && loss.toolRequestSent);

/**
 * The one way to the server that keeps Work Items, skills and instructions: this one, or the one
 * that sends its copies here. Who asks does not know which, and nothing waits for it but the tool
 * call that asks.
 */
export const makeAskMainServer = Effect.gen(function* () {
  const keeps = yield* keepsProducts;
  const asOneChange = yield* ChangeGate.makeAsOneChange;
  // Each is missing where this server has nothing of the kind, as in a test of one part.
  const received = yield* Effect.serviceOption(ReceivedCopies.ReceivedCopies);
  const links = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const peers = yield* Effect.serviceOption(PeerMcpClient.PeerMcpClient);
  const random = yield* SecureRandom.SecureRandom;

  /** The main server's id and name, once this computer's link to it is one it accepts. */
  const reachable = Effect.fn("MainServer.reachable")(function* () {
    const main = Option.isNone(received) ? null : yield* received.value.mainServer;
    if (main === null || Option.isNone(links) || Option.isNone(peers))
      return yield* failure(
        "orchestration_error",
        `No linked computer is ${JOB} any more. ${CARRY_ON}`,
      );
    const { environmentId, label } = main;
    const link = yield* links.value
      .get(environmentId)
      .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
    // Links that are switched off say so themselves.
    if (links.value.disabled === undefined) {
      if (Option.isNone(link))
        return yield* failure(
          "capability_denied",
          `This computer has no link to ${label}, ${JOB}. Ask the person to link this computer to it in Settings > Environments, with full access. ${CARRY_ON}`,
        );
      if (link.value.access !== "full-access")
        return yield* failure(
          "capability_denied",
          `This computer is linked to ${label}, ${JOB}, without full access. Ask the person to link it again with full access in Settings > Environments. ${CARRY_ON}`,
        );
    }
    return { environmentId, label, links: links.value, peers: peers.value };
  });

  const forward = Effect.fn("MainServer.forward")(function* <Input, Success, Failure>(
    served: Served<Input, Success, Failure>,
    input: Input,
    from: AskingAgent,
  ) {
    const caller = yield* loadCaller();
    // Its own link fences it here, and over this computer's link that fence would be gone.
    yield* assertNotLinked(caller, "use this environment's links");
    const main = yield* reachable();
    const { environmentId, label } = main;
    const sent = yield* served.encodeInput(input);
    // The main server saves nothing twice under one id, so a lost reply can be asked for again.
    const requestId = yield* random.uuidV4();
    const once = main.peers
      .call({
        environmentId,
        tool: MainServerToolkit.tools.moorage_main_server.name,
        arguments: { operation: served.name, requestId, from, input: sent },
        limits: caller.limits,
        ...(caller.caller === undefined
          ? {}
          : { sender: { ...from.thread, title: caller.caller.title } }),
        success: MainServerAnswer,
      })
      .pipe(
        Effect.timeoutOrElse({
          duration: Duration.sum(
            ANSWER_WITHIN,
            Duration.seconds(encodeJson(sent).length / SLOWEST_BYTES_PER_SECOND),
          ),
          orElse: () => Effect.fail(PeerMcpClient.PeerTransportFailure.from({ kind: "replyLost" })),
        }),
        Effect.result,
      );

    let arrived = false;
    let result = yield* once;
    for (const wait of AGAIN_AFTER) {
      if (result._tag === "Success" || !isTransportFailure(result.failure)) break;
      arrived ||= mayHaveArrived(result.failure);
      // One that is off has not got the request at all.
      if (!arrived && result.failure.loss.kind === "unreachable") break;
      yield* Effect.sleep(wait);
      result = yield* once;
    }
    if (result._tag === "Success") {
      const answer = result.success;
      if (answer.outcome === "unsure") return yield* unsure(label);
      if (answer.outcome === "unknown") return yield* unfit(label);
      const saved = answer.outcome === "done" && served.writes;
      return yield* served.readAnswer(
        answer,
        failure(
          "orchestration_error",
          `${label} answered in a way this version does not know${saved ? ", but it saved the change" : ""}. Ask the person to update Moorage Next on both computers.`,
        ),
      );
    }

    const error = result.failure;
    if (isTransportFailure(error)) arrived ||= mayHaveArrived(error);
    if (arrived && served.writes) return yield* unsure(label);
    if (isTransportFailure(error))
      return yield* failure(
        "orchestration_error",
        `${label}, ${JOB}, did not answer. It may be off or starting. ${CARRY_ON}`,
      );
    if (error.code === "invalid_request") {
      // It has no such tool: its descriptor says whether it knows other computers' agents at all.
      const knows = yield* main.links.resolve(environmentId).pipe(
        Effect.map(({ capabilities }) => capabilities.moorageMainServer === true),
        Effect.orElseSucceed(() => true),
      );
      if (knows) return yield* unfit(label);
      return yield* failure(
        "capability_denied",
        `${label}, ${JOB}, runs a version of Moorage Next that is too old to answer other computers. Ask the person to update ${label}. ${CARRY_ON}`,
      );
    }
    return yield* failure(
      error.code === "capability_denied" ? "capability_denied" : "orchestration_error",
      `${label}, ${JOB}, could not be asked. ${error.message} ${CARRY_ON}`,
    );
  });

  return <Input, Success, Failure>(
    served: Served<Input, Success, Failure>,
    input: Input,
    from: AskingAgent,
  ): Effect.Effect<
    Success,
    Failure | OrchestratorMcpFailure,
    Effect.Services<ReturnType<typeof loadCaller>>
  > => {
    if (!keeps) return forward(served, input, from);
    const answer = served.run(input, from);
    return served.writes ? asOneChange(answer) : answer;
  };
});
