import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it } from "vite-plus/test";

import { modelMentionsFor } from "./moorageModelPaste.ts";

const LAPTOP = EnvironmentId.make("laptop");
const DESKTOP = EnvironmentId.make("desktop");

const account = (id: string, driver: string, model: string, email?: string, name?: string) => ({
  instanceId: ProviderInstanceId.make(id),
  driver: ProviderDriverKind.make(driver),
  displayName: name ?? id,
  enabled: true,
  auth: { status: "authenticated" as const, ...(email ? { email } : {}) },
  models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
});
const claude = (id: string, email: string) => account(id, "claudeAgent", "opus", email);

const accounts = new Map([
  [
    LAPTOP,
    [
      account("claudeAgent", "claudeAgent", "opus", "main@example.com", "main"),
      claude("work", "work@example.com"),
      account("antigravity", "antigravity", "neon", undefined, "someone"),
      account("codex", "codex", "luna", "codex@example.com"),
    ],
  ],
  [
    DESKTOP,
    [
      claude("claudeAgent", "work@example.com"),
      account("antigravity_2", "antigravity", "neon", undefined, "someone"),
    ],
  ],
]);

const paste = (text: string, environmentId: EnvironmentId, copiedFrom?: EnvironmentId) =>
  modelMentionsFor({ text, environmentId, copiedFrom, accounts });

it("names the same account by the id it has on the other computer", () => {
  expect(
    paste(
      "5 × model:work/opus effort:high and 2 × model:antigravity/neon effort:xhigh, go",
      DESKTOP,
      LAPTOP,
    ),
  ).toEqual({
    text: "5 × model:claudeAgent/opus effort:high and 2 × model:antigravity_2/neon effort:xhigh, go",
    missing: [],
  });
  // Without knowing where it was copied, only what is unknown here is looked up.
  expect(paste("model:antigravity/neon and model:claudeAgent/opus", DESKTOP).text).toBe(
    "model:antigravity_2/neon and model:claudeAgent/opus",
  );
});

it("never lets an id stand for another account, and says which one is missing", () => {
  expect(paste("3 × model:claudeAgent/opus effort:high", DESKTOP, LAPTOP)).toEqual({
    text: "3 × model:any-claudeAgent/opus effort:high",
    missing: [{ name: "main", replaced: true }],
  });
  expect(paste("model:codex/luna", DESKTOP, LAPTOP)).toEqual({
    text: "model:codex/luna",
    missing: [{ name: "codex", replaced: false }],
  });
});

it("leaves alone what it can't judge", () => {
  for (const text of ["model:nobody/opus", "2 × model:any-claudeAgent/opus", "no model here"]) {
    expect(paste(text, DESKTOP, LAPTOP)).toEqual({ text, missing: [] });
  }
  expect(paste("model:claudeAgent/opus", LAPTOP, LAPTOP).text).toBe("model:claudeAgent/opus");
});
