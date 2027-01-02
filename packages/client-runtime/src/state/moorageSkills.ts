import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  MoorageSkillDetail,
  MoorageSkillProposalsList,
  MoorageSkillsList,
} from "@t3tools/contracts/moorageSkills";
import type { OrchestrationV2RunStatus } from "@t3tools/contracts/orchestrationV2";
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

const NOT_STARTED: ReadonlySet<OrchestrationV2RunStatus> = new Set([
  "preparing",
  "queued",
  "starting",
]);
const UNDER_WAY: ReadonlySet<OrchestrationV2RunStatus> = new Set(["running", "waiting"]);

/**
 * What a query reads again on: null until `read` gives another value than its first, which came
 * with the first answer. `read` returns null for not known yet.
 */
function changeSignal(
  read: (get: Atom.AtomContext, last: string | null) => string | null,
): Atom.Atom<string | null> {
  // Outside the node, which goes with its last reader while the query keeps its answer.
  let first: string | null = null;
  let last: string | null = null;
  return Atom.make((get) => {
    last = read(get, last) ?? last;
    first ??= last;
    return last === first ? null : last;
  });
}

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
    changeSignal((get) =>
      Option.match(AsyncResult.value(get(changes({ environmentId, input: {} }))), {
        onNone: () => null,
        onSome: (change) => String(change.revision),
      }),
    ),
  );
  const changedProducts = Atom.family((environmentId: EnvironmentId) =>
    changeSignal((get) =>
      Option.match(AsyncResult.value(get(productChanges({ environmentId, input: {} }))), {
        onNone: () => null,
        onSome: (change) => String(change.revision),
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

  /** A picture or other file that is not text, by its digest. */
  const file = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:moorage-skills:file",
    tag: WS_METHODS.moorageSkillsFile,
    isFinal: () => true,
    staleTimeMs: Infinity,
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

  /** Skills on the server's disk that agents have by themselves. */
  const localList = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:moorage-skills:local-list",
    tag: WS_METHODS.moorageSkillsLocalList,
    refreshTrigger: ({ environmentId }) => changedRevision(environmentId),
  });

  const localRead = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:moorage-skills:local-read",
    tag: WS_METHODS.moorageSkillsLocalRead,
    isFinal: () => true,
  });

  const forThread = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:moorage-skills:for-thread",
    tag: WS_METHODS.moorageSkillsForThread,
    refreshTrigger: ({ environmentId, input: { threadId } }) => {
      const turn = changeSignal((get, last) => {
        const shell =
          threadId === undefined ? null : get(threads.threadShellAtom({ environmentId, threadId }));
        if (shell === null) return null;
        const run = shell.latestRun;
        // A turn that waits to start has been given nothing yet.
        if (run === null || NOT_STARTED.has(run.status)) return last ?? "none";
        return `${run.runId}:${UNDER_WAY.has(run.status) ? "started" : "ended"}`;
      });
      return Atom.make((get) =>
        [get(changedRevision(environmentId)), get(changedProducts(environmentId)), get(turn)].join(
          ":",
        ),
      );
    },
  });

  return {
    list,
    get,
    revision,
    file,
    proposals,
    proposal,
    forThread,
    localList,
    localRead,
    create: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-skills:create",
      tag: WS_METHODS.moorageSkillsCreate,
    }),
    publish: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-skills:publish",
      tag: WS_METHODS.moorageSkillsPublish,
    }),
    endTrial: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-skills:end-trial",
      tag: WS_METHODS.moorageSkillsEndTrial,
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
    setReplacesOwn: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-skills:set-replaces-own",
      tag: WS_METHODS.moorageSkillsSetReplacesOwn,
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
    localAdd: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-skills:local-add",
      tag: WS_METHODS.moorageSkillsLocalAdd,
    }),
  };
}
