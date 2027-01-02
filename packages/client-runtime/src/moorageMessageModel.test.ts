import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import { messageModelSelection, pickedQueuedModels } from "./moorageMessageModel.ts";

const model = (instance: string, effort?: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make(instance),
  model: "model-1",
  ...(effort ? { options: [{ id: "effort", value: effort }] } : {}),
});
const thread = model("first");

const queue = (
  ...messages: ReadonlyArray<{ readonly on: ModelSelection; readonly follows?: true }>
) =>
  ({
    runs: messages.map(({ on }, index) => ({
      status: "queued",
      userMessageId: `message-${index}`,
      modelSelection: on,
    })),
    messages: messages.map(({ follows }, index) => ({
      id: `message-${index}`,
      ...(follows ? { followsThreadSelection: true } : {}),
    })),
  }) as unknown as Parameters<typeof pickedQueuedModels>[0];

describe("messageModelSelection", () => {
  it.each([
    ["the thread's own account", thread, queue(), undefined],
    [
      "the same account behind messages that follow it",
      thread,
      queue({ on: model("old"), follows: true }),
      undefined,
    ],
    ["another account", model("second"), queue(), model("second")],
    ["another effort", model("first", "high"), queue(), model("first", "high")],
    // The message for the second account switches the thread, so this one has to switch it back.
    [
      "the thread's account behind a message for another",
      thread,
      queue({ on: model("second") }),
      thread,
    ],
  ])("names a model only when it has to: %s", (_case, pick, projection, sent) => {
    expect(messageModelSelection({ pick, thread, ahead: pickedQueuedModels(projection) })).toEqual(
      sent,
    );
  });
});
