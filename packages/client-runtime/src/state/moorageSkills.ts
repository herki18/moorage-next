import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  MoorageResolvedSkillSet,
  MoorageSkillDetail,
  MoorageSkillProposalsList,
  MoorageSkillRevisionDetail,
  MoorageSkillsList,
} from "@t3tools/contracts/moorageSkills";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { persistQuery } from "./queryPersistence.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/**
 * The Skills an environment keeps (on the same home server that keeps Products and Work).
 * Subscribes to one monotonic revision stream so lists, open skills, proposals, and resolved
 * project skill sets refresh cleanly after every human or agent write.
 */
export function createMoorageSkillsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const changes = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:moorage-skills:changes",
    tag: WS_METHODS.moorageSkillsSubscribe,
  });
  const changedRevision = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      Option.match(AsyncResult.value(get(changes({ environmentId, input: {} }))), {
        onNone: () => null,
        onSome: (change) => change.revision,
      }),
    ),
  );

  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:moorage-skills:list",
    tag: WS_METHODS.moorageSkillsList,
    persistence: persistQuery(MoorageSkillsList),
    refreshTrigger: ({ environmentId }) => changedRevision(environmentId),
  });

  const detail = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:moorage-skills:detail",
    tag: WS_METHODS.moorageSkillsGet,
    persistence: persistQuery(MoorageSkillDetail),
    refreshTrigger: ({ environmentId }) => changedRevision(environmentId),
  });

  const revision = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:moorage-skills:revision",
    tag: WS_METHODS.moorageSkillsRevision,
    persistence: persistQuery(MoorageSkillRevisionDetail),
  });

  const proposals = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:moorage-skills:proposals",
    tag: WS_METHODS.moorageSkillsProposalsList,
    persistence: persistQuery(MoorageSkillProposalsList),
    refreshTrigger: ({ environmentId }) => changedRevision(environmentId),
  });

  const resolved = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:moorage-skills:resolve",
    tag: WS_METHODS.moorageSkillsResolve,
    persistence: persistQuery(MoorageResolvedSkillSet),
    refreshTrigger: ({ environmentId }) => changedRevision(environmentId),
  });

  return {
    list,
    detail,
    revision,
    proposals,
    resolved,
    create: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-skills:create",
      tag: WS_METHODS.moorageSkillsCreate,
    }),
    publish: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-skills:publish",
      tag: WS_METHODS.moorageSkillsPublish,
    }),
    setBinding: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-skills:set-binding",
      tag: WS_METHODS.moorageSkillsSetBinding,
    }),
    resetBinding: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-skills:reset-binding",
      tag: WS_METHODS.moorageSkillsResetBinding,
    }),
    setScope: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-skills:set-scope",
      tag: WS_METHODS.moorageSkillsSetScope,
    }),
    retire: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-skills:retire",
      tag: WS_METHODS.moorageSkillsRetire,
    }),
    unretire: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-skills:unretire",
      tag: WS_METHODS.moorageSkillsUnretire,
    }),
    approveProposal: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-skills:proposal-approve",
      tag: WS_METHODS.moorageSkillsProposalApprove,
    }),
    rejectProposal: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-skills:proposal-reject",
      tag: WS_METHODS.moorageSkillsProposalReject,
    }),
  };
}
