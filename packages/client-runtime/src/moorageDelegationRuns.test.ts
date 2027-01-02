import { MessageId, NodeId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { formatDelegation } from "./moorageDelegation.ts";
import { delegationResults } from "./moorageDelegationRuns.ts";

type Input = Parameters<typeof delegationResults>[0];
const OPUS = "claude-opus-5-6";
const claude = ProviderDriverKind.make("claudeAgent");
const opus = (count: number, instanceId = "work") =>
  formatDelegation({ count, instanceId, model: OPUS, effort: "high" });

const run = (ordinal: number, status: Input["runs"][number]["status"] = "completed") => ({
  id: RunId.make(`run-${ordinal}`),
  ordinal,
  userMessageId: MessageId.make(`message-${ordinal}`),
  rootNodeId: NodeId.make(`root-${ordinal}`),
  status,
});
const failure = (
  ordinal: number,
  reason: "usage_limit" | "provider_error",
): Input["turnItems"][number] => {
  const { id, rootNodeId } = run(ordinal);
  return {
    id: TurnItemId.make(`error-${ordinal}`),
    threadId: ThreadId.make("main"),
    runId: id,
    nodeId: rootNodeId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "failed",
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-12-24T10:01:00.000Z"),
    type: "error",
    failure: {
      class: reason,
      message: "Individual quota reached.",
      code: null,
      retryable: null,
      resetAt: "2026-12-24T12:00:00.000Z",
    },
  };
};
const message = (ordinal: number, createdBy: "user" | "agent" = "user") => ({
  id: MessageId.make(`message-${ordinal}`),
  createdBy,
});

function helper(
  name: string,
  extra: {
    readonly run?: number;
    readonly account?: string;
    readonly model?: string;
    readonly effort?: string;
    readonly status?: Input["subagents"][number]["status"];
    readonly child?: string;
    readonly at?: string;
    readonly delivery?: NonNullable<Input["subagents"][number]["completionDelivery"]>["state"];
  } = {},
): Input["subagents"][number] {
  const at = DateTime.makeUnsafe(extra.at ?? "2026-12-24T10:00:10.000Z");
  const providerInstanceId = ProviderInstanceId.make(extra.account ?? "work");
  const model = extra.model ?? OPUS;
  return {
    id: NodeId.make(name),
    runId: RunId.make(`run-${extra.run ?? 1}`),
    driver: claude,
    providerInstanceId,
    childThreadId: ThreadId.make(extra.child ?? `thread-${name}`),
    model,
    modelSelection: {
      instanceId: providerInstanceId,
      model,
      options: [{ id: "effort", value: extra.effort ?? "high" }],
    },
    status: extra.status ?? "completed",
    ...(extra.delivery && {
      completionDelivery: { state: extra.delivery, observedByRunId: null },
    }),
    title: name,
    startedAt: at,
    updatedAt: at,
  };
}

const results = (text: string, input: Partial<Input> = {}) =>
  delegationResults({
    message: { id: "message-1", text, createdAt: "2026-12-24T10:00:00.000Z" },
    runs: [run(1)],
    messages: [message(1)],
    subagents: [],
    turnItems: [],
    anyDriver: (id) => (id === "any-claudeAgent" ? claude : null),
    isOutOfLimit: () => false,
    ...input,
  });
const names = (found: ReturnType<typeof results>) =>
  found?.map(({ helpers }) => helpers.map(({ title }) => title));

describe("delegationResults", () => {
  it("is null for a message that only names a model", () => {
    expect(results(`Ask model:work/${OPUS} about it`)).toBeNull();
  });

  it("tells who works, who is done and who stopped, and at whose limit", () => {
    const found = results(`Use ${opus(4)}`, {
      runs: [run(1, "running")],
      subagents: [
        helper("a", { status: "running" }),
        helper("b"),
        helper("c", { status: "failed" }),
        helper("d", { status: "failed" }),
      ],
      isOutOfLimit: (id) => id === "thread-d",
    });
    expect(found?.[0]?.helpers.map(({ state }) => state)).toEqual([
      "working",
      "done",
      "stopped",
      "out-of-limit",
    ]);
  });

  it("says how many are missing only once the turn has ended", () => {
    const subagents = [helper("a"), helper("b"), helper("c")];
    expect(results(`Use ${opus(5)}`, { subagents })?.[0]?.missing).toBe(2);
    const running = { subagents, runs: [run(1, "running")] };
    expect(results(`Use ${opus(5)}`, running)?.[0]?.missing).toBe(0);
  });

  it("waits with the missing ones while the agent may still start them itself", () => {
    const missing = (last: Parameters<typeof helper>[1], input: Partial<Input> = {}) =>
      results(`Use ${opus(5)}`, {
        subagents: [helper("a", { delivery: "delivered" }), helper("b"), helper("c", last)],
        ...input,
      })?.[0]?.missing;
    expect(missing({ status: "running" })).toBe(0);
    // Waits for an answer.
    expect(missing({ status: "waiting" })).toBe(0);
    // Finished, and the agent is about to be woken with the result.
    expect(missing({ delivery: "pending" })).toBe(0);
    expect(missing({ delivery: "claimed" })).toBe(0);
    const woken = { messages: [message(1), message(2, "agent")] };
    const delivered = { delivery: "delivered" } as const;
    expect(missing(delivered, { ...woken, runs: [run(1), run(2, "running")] })).toBe(0);
    expect(missing(delivered, { ...woken, runs: [run(1), run(2)] })).toBe(2);
    // Stopped by the user, so nobody is woken.
    expect(missing({ status: "cancelled", delivery: "disposed" })).toBe(2);
    // At a usage limit its work is over once the agent knows.
    const isOutOfLimit: Input["isOutOfLimit"] = (id) => id === "thread-c";
    expect(missing({ status: "failed", delivery: "claimed" }, { isOutOfLimit })).toBe(0);
    expect(missing({ status: "failed", delivery: "delivered" }, { isOutOfLimit })).toBe(2);
  });

  it("knows when the main agent stopped at its own limit, unless it went on since", () => {
    const text = `Use ${opus(5)}`;
    const limited = { runs: [run(1, "failed")], turnItems: [failure(1, "usage_limit")] };
    const resetAt = "2026-12-24T12:00:00.000Z";
    expect(results(text, limited)?.[0]).toMatchObject({ missing: 5, agentLimit: { resetAt } });
    const resumed = { ...limited, runs: [run(1, "failed"), run(2)], messages: [message(1)] };
    expect(results(text, resumed)?.[0]?.agentLimit).toBeNull();
    const broken = { ...limited, turnItems: [failure(1, "provider_error")] };
    expect(results(text, broken)?.[0]?.agentLimit).toBeNull();
  });

  it("keeps two delegations of one message apart, by model and account", () => {
    const text = `Use ${opus(1, "other")} and ${opus(2, "any-claudeAgent")}`;
    const subagents = [
      helper("a", { account: "work" }),
      helper("b", { account: "other" }),
      helper("c", { account: "work" }),
    ];
    expect(names(results(text, { subagents }))).toEqual([["b"], ["a", "c"]]);
  });

  it("still counts one that went to another model, with what it really ran on", () => {
    const [found] = results(`Use ${opus(2)}`, {
      subagents: [helper("a"), helper("b", { model: "claude-haiku-5-5", effort: "low" })],
    })!;
    expect(found).toMatchObject({
      missing: 0,
      helpers: [{ model: OPUS }, { model: "claude-haiku-5-5", effort: "low" }],
    });
  });

  it("leaves out what the agent starts for other work once all it was asked for have started", () => {
    const other = { account: "other", model: "claude-haiku-5-5" };
    const asked = [helper("a"), helper("b")];
    const text = `Use ${opus(2)}`;
    const found = results(text, { subagents: [helper("own", other), ...asked, helper("more")] });
    expect(names(found)).toEqual([["a", "b"]]);
    const short = results(text, {
      subagents: [helper("a"), helper("x", other), helper("y", other)],
    });
    expect(names(short)).toEqual([["a", "x"]]);
  });

  it("counts what the agent starts later by itself, not what the next message asks for", () => {
    const subagents = [helper("a"), helper("b", { run: 2 }), helper("c", { run: 3 })];
    const runs = [run(1), run(2), run(3)];
    const messages = [message(1), message(2, "agent"), message(3)];
    expect(names(results(`Use ${opus(2)}`, { subagents, runs, messages }))).toEqual([["a", "b"]]);
  });

  it("counts a subagent once however often it was written to", () => {
    const subagents = [helper("a", { child: "same" }), helper("a again", { child: "same" })];
    expect(results(`Use ${opus(2)}`, { subagents })?.[0]).toMatchObject({ missing: 1 });
  });

  it("gives a message sent into a running turn only what started after it", () => {
    const found = results(`Use ${opus(1)}`, {
      message: {
        id: "steer",
        runId: "run-1",
        text: `Use ${opus(1)}`,
        createdAt: "2026-12-24T10:05:00.000Z",
      },
      subagents: [helper("before"), helper("after", { at: "2026-12-24T10:06:00.000Z" })],
    });
    expect(names(found)).toEqual([["after"]]);
  });
});
