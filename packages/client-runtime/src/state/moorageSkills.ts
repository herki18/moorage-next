import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  MoorageSkillDetail,
  MoorageSkillProposalsList,
  MoorageSkillsList,
} from "@t3tools/contracts/moorageSkills";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { persistQuery } from "./queryPersistence.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/**
 * The skills a server keeps. Use all but `forThread` only for the one server that keeps Products;
 * `forThread` asks the thread's own server, which may be another. Read again after every change.
 */
export function createMoorageSkillsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  threads: {
    readonly threadShellAtom: (
      ref: ScopedThreadRef,
    ) => Atom.Atom<Pick<EnvironmentThreadShell, "latestRun"> | null>;
  },
) {
  const changes = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:moorage-skills:changes",
    tag: WS_METHODS.moorageSkillsSubscribe,
  });
  const productChanges = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:moorage-skills:product-changes",
    tag: WS_METHODS.moorageProductsSubscribe,
  });
  const changedRevision = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      Option.match(AsyncResult.value(get(changes({ environmentId, input: {} }))), {
        onNone: () => null,
        onSome: (change) => change.revision,
      }),
    ),
  );
  const changedProducts = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      Option.match(AsyncResult.value(get(productChanges({ environmentId, input: {} }))), {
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

  const get = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:moorage-skills:get",
    tag: WS_METHODS.moorageSkillsGet,
    persistence: persistQuery(MoorageSkillDetail),
    refreshTrigger: ({ environmentId }) => changedRevision(environmentId),
  });

  const revision = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:moorage-skills:revision",
    tag: WS_METHODS.moorageSkillsRevision,
    isFinal: () => true,
  });

  const proposals = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:moorage-skills:proposals",
    tag: WS_METHODS.moorageSkillsProposalsList,
    persistence: persistQuery(MoorageSkillProposalsList),
    refreshTrigger: ({ environmentId }) => changedRevision(environmentId),
  });

  const proposal = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:moorage-skills:proposal",
    tag: WS_METHODS.moorageSkillsProposalGet,
    refreshTrigger: ({ environmentId }) => changedRevision(environmentId),
  });

  const forThread = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:moorage-skills:for-thread",
    tag: WS_METHODS.moorageSkillsForThread,
    refreshTrigger: ({ environmentId, input: { threadId } }) =>
      Atom.make((get) => {
        const run =
          threadId === undefined
            ? null
            : get(threads.threadShellAtom({ environmentId, threadId }))?.latestRun;
        // The status too: what a turn was given is written down shortly after the turn appears.
        return [
          get(changedRevision(environmentId)),
          get(changedProducts(environmentId)),
          run?.runId,
          run?.status,
        ].join(":");
      }),
  });

  return {
    list,
    get,
    revision,
    proposals,
    proposal,
    forThread,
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
    linkRead: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-skills:link-read",
      tag: WS_METHODS.moorageSkillsLinkRead,
    }),
    linkAdd: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-skills:link-add",
      tag: WS_METHODS.moorageSkillsLinkAdd,
    }),
    linkCheck: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-skills:link-check",
      tag: WS_METHODS.moorageSkillsLinkCheck,
    }),
  };
}
