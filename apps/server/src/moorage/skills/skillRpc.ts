import {
  type MoorageLocalSkillReadInput,
  type MoorageLocalSkillsAddInput,
  type MoorageSkillCreateInput,
  type MoorageSkillFileContentInput,
  type MoorageSkillGetInput,
  type MoorageSkillLifecycleInput,
  type MoorageSkillLinkAddInput,
  type MoorageSkillLinkCheckInput,
  type MoorageSkillLinkReadInput,
  type MoorageSkillProposalDecisionInput,
  type MoorageSkillProposalGetInput,
  type MoorageSkillProposalsListInput,
  type MoorageSkillPublishInput,
  type MoorageSkillResetBindingInput,
  type MoorageSkillResolveInput,
  type MoorageSkillRevisionInput,
  type MoorageSkillSetBindingInput,
  type MoorageSkillSetReplacesOwnInput,
  type MoorageSkillSetScopeInput,
  type MoorageSkillsForThreadInput,
  type MoorageSkillsListInput,
  MoorageSkillUnavailableError,
} from "@t3tools/contracts/moorageSkills";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { makeOnMainServer } from "../mainServer/MainServerChoice.ts";
import * as SkillLinks from "./github/SkillLinks.ts";
import * as LocalSkills from "./LocalSkills.ts";
import * as SkillStore from "./SkillStore.ts";
import * as ThreadSkills from "./ThreadSkills.ts";

/** A call over the app's connection is the server's own person; agents use the Skills MCP tools. */
const PERSON: MoorageWorkActor = { type: "person", name: null };

/** The handlers of `moorage.skills.*`. They answer also where the storage is not open. */
export const makeSkillRpcHandlers = Effect.gen(function* () {
  const store = yield* Effect.serviceOption(SkillStore.SkillStore);
  const onMain = yield* makeOnMainServer;
  const using =
    <S>(service: Option.Option<S>) =>
    <A, E, R>(use: (service: S) => Effect.Effect<A, E, R>) =>
      onMain(service).pipe(
        Effect.mapError((operation) => new MoorageSkillUnavailableError({ operation })),
        Effect.flatMap(use),
      );
  const withStore = using(store);
  const threadSkills = yield* Effect.serviceOption(ThreadSkills.ThreadSkills);
  const withLinks = using(yield* Effect.serviceOption(SkillLinks.SkillLinks));
  const withLocal = using(yield* Effect.serviceOption(LocalSkills.LocalSkills));

  return {
    [WS_METHODS.moorageSkillsList]: (input: MoorageSkillsListInput) =>
      withStore((service) => service.list(input)),
    [WS_METHODS.moorageSkillsSubscribe]: () =>
      Stream.unwrap(withStore((service) => Effect.succeed(service.changes))),
    [WS_METHODS.moorageSkillsGet]: (input: MoorageSkillGetInput) =>
      withStore((service) => service.get(input.name)),
    [WS_METHODS.moorageSkillsRevision]: (input: MoorageSkillRevisionInput) =>
      withStore((service) => service.getRevision(input)),
    [WS_METHODS.moorageSkillsFile]: ({ digest }: MoorageSkillFileContentInput) =>
      withStore((service) => Effect.map(service.fileContent(digest), (data) => ({ data }))),
    [WS_METHODS.moorageSkillsCreate]: (input: MoorageSkillCreateInput) =>
      withStore((service) => service.create(input, PERSON)),
    [WS_METHODS.moorageSkillsPublish]: (input: MoorageSkillPublishInput) =>
      withStore((service) => service.publish(input, PERSON)),
    [WS_METHODS.moorageSkillsEndTrial]: (input: MoorageSkillLifecycleInput) =>
      withStore((service) => service.endTrial(input, PERSON)),
    [WS_METHODS.moorageSkillsSetBinding]: (input: MoorageSkillSetBindingInput) =>
      withStore((service) => service.setBinding(input, PERSON)),
    [WS_METHODS.moorageSkillsResetBinding]: (input: MoorageSkillResetBindingInput) =>
      withStore((service) => service.resetBinding(input, PERSON)),
    [WS_METHODS.moorageSkillsSetScope]: (input: MoorageSkillSetScopeInput) =>
      withStore((service) => service.setScope(input, PERSON)),
    [WS_METHODS.moorageSkillsSetReplacesOwn]: (input: MoorageSkillSetReplacesOwnInput) =>
      withStore((service) => service.setReplacesOwn(input, PERSON)),
    [WS_METHODS.moorageSkillsRetire]: (input: MoorageSkillLifecycleInput) =>
      withStore((service) => service.retire(input, PERSON)),
    [WS_METHODS.moorageSkillsUnretire]: (input: MoorageSkillLifecycleInput) =>
      withStore((service) => service.unretire(input, PERSON)),
    [WS_METHODS.moorageSkillsProposalsList]: (input: MoorageSkillProposalsListInput) =>
      withStore((service) => service.listProposals(input)),
    [WS_METHODS.moorageSkillsProposalGet]: (input: MoorageSkillProposalGetInput) =>
      withStore((service) => service.getProposal(input.proposalId)),
    [WS_METHODS.moorageSkillsProposalApprove]: (input: MoorageSkillProposalDecisionInput) =>
      withStore((service) => service.approveProposal(input, PERSON)),
    [WS_METHODS.moorageSkillsProposalReject]: (input: MoorageSkillProposalDecisionInput) =>
      withStore((service) => service.rejectProposal(input, PERSON)),
    [WS_METHODS.moorageSkillsResolve]: (input: MoorageSkillResolveInput) =>
      withStore((service) => service.resolveForProject(input.project)),
    [WS_METHODS.moorageSkillsForThread]: (input: MoorageSkillsForThreadInput) =>
      Option.match(threadSkills, {
        onNone: () => Effect.fail(new MoorageSkillUnavailableError({ operation: "open" })),
        onSome: (service) => service.forThread(input),
      }),
    [WS_METHODS.moorageSkillsLinkRead]: (input: MoorageSkillLinkReadInput) =>
      withLinks((service) => service.read(input)),
    [WS_METHODS.moorageSkillsLinkAdd]: (input: MoorageSkillLinkAddInput) =>
      withLinks((service) => service.add(input, PERSON)),
    [WS_METHODS.moorageSkillsLinkCheck]: (input: MoorageSkillLinkCheckInput) =>
      withLinks((service) => service.check(input, PERSON)),
    [WS_METHODS.moorageSkillsLocalList]: () => withLocal((service) => service.list),
    [WS_METHODS.moorageSkillsLocalRead]: (input: MoorageLocalSkillReadInput) =>
      withLocal((service) => service.read(input)),
    [WS_METHODS.moorageSkillsLocalAdd]: (input: MoorageLocalSkillsAddInput) =>
      withLocal((service) => service.add(input, PERSON)),
  };
});
