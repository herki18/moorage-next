import {
  type MoorageSkillCreateInput,
  type MoorageSkillGetInput,
  type MoorageSkillLifecycleInput,
  type MoorageSkillProposalDecisionInput,
  type MoorageSkillProposalsListInput,
  type MoorageSkillPublishInput,
  type MoorageSkillResetBindingInput,
  type MoorageSkillResolveInput,
  type MoorageSkillRevisionInput,
  type MoorageSkillSetBindingInput,
  type MoorageSkillSetScopeInput,
  type MoorageSkillsListInput,
  MoorageSkillUnavailableError,
} from "@t3tools/contracts/moorageSkills";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { keepsProducts } from "../products/home.ts";
import * as SkillStore from "./SkillStore.ts";

/** A call over the app's connection is the server's own person; agents use the Skills MCP tools. */
const PERSON: MoorageWorkActor = { type: "person", name: null };

/** The handlers of `moorage.skills.*`. They answer also where the storage is not open. */
export const makeSkillRpcHandlers = Effect.gen(function* () {
  const store = yield* Effect.serviceOption(SkillStore.SkillStore);
  const missing = new MoorageSkillUnavailableError({
    operation: (yield* keepsProducts) ? "open" : "elsewhere",
  });
  const withStore = <A, E, R>(
    use: (service: SkillStore.SkillStore["Service"]) => Effect.Effect<A, E, R>,
  ) =>
    Option.match(store, {
      onNone: (): Effect.Effect<A, E | MoorageSkillUnavailableError, R> => Effect.fail(missing),
      onSome: use,
    });

  return {
    [WS_METHODS.moorageSkillsList]: (input: MoorageSkillsListInput) =>
      withStore((service) => service.list(input)),
    [WS_METHODS.moorageSkillsSubscribe]: () =>
      Stream.unwrap(withStore((service) => Effect.succeed(service.changes))),
    [WS_METHODS.moorageSkillsGet]: (input: MoorageSkillGetInput) =>
      withStore((service) => service.get(input.name)),
    [WS_METHODS.moorageSkillsRevision]: (input: MoorageSkillRevisionInput) =>
      withStore((service) => service.getRevision(input)),
    [WS_METHODS.moorageSkillsCreate]: (input: MoorageSkillCreateInput) =>
      withStore((service) => service.create(input, PERSON)),
    [WS_METHODS.moorageSkillsPublish]: (input: MoorageSkillPublishInput) =>
      withStore((service) => service.publish(input, PERSON)),
    [WS_METHODS.moorageSkillsSetBinding]: (input: MoorageSkillSetBindingInput) =>
      withStore((service) => service.setBinding(input, PERSON)),
    [WS_METHODS.moorageSkillsResetBinding]: (input: MoorageSkillResetBindingInput) =>
      withStore((service) => service.resetBinding(input, PERSON)),
    [WS_METHODS.moorageSkillsSetScope]: (input: MoorageSkillSetScopeInput) =>
      withStore((service) => service.setScope(input, PERSON)),
    [WS_METHODS.moorageSkillsRetire]: (input: MoorageSkillLifecycleInput) =>
      withStore((service) => service.retire(input, PERSON)),
    [WS_METHODS.moorageSkillsUnretire]: (input: MoorageSkillLifecycleInput) =>
      withStore((service) => service.unretire(input, PERSON)),
    [WS_METHODS.moorageSkillsProposalsList]: (input: MoorageSkillProposalsListInput) =>
      withStore((service) => service.listProposals(input)),
    [WS_METHODS.moorageSkillsProposalApprove]: (input: MoorageSkillProposalDecisionInput) =>
      withStore((service) => service.approveProposal(input, PERSON)),
    [WS_METHODS.moorageSkillsProposalReject]: (input: MoorageSkillProposalDecisionInput) =>
      withStore((service) => service.rejectProposal(input, PERSON)),
    [WS_METHODS.moorageSkillsResolve]: (input: MoorageSkillResolveInput) =>
      withStore((service) => service.resolveForProject(input.project)),
  };
});
