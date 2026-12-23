import { expect, it } from "@effect/vitest";

import { agentWorkers, applyAgentWorkers, isAgentWorkerVariable } from "./agentWorkers.ts";

it("limits what agents inherit, without touching a number the owner set", () => {
  const env: NodeJS.ProcessEnv = { CARGO_BUILD_JOBS: "3" };
  applyAgentWorkers(env, agentWorkers(null, 24));
  expect(env).toMatchObject({ VITEST_MAX_WORKERS: "6", CARGO_BUILD_JOBS: "3" });
  expect(isAgentWorkerVariable("VITEST_MAX_WORKERS")).toBe(true);
  expect(isAgentWorkerVariable("CARGO_BUILD_JOBS")).toBe(false);

  applyAgentWorkers(env, agentWorkers(4, 24));
  expect(env.VITEST_MAX_WORKERS).toBe("4");

  applyAgentWorkers(env, agentWorkers(0, 24));
  expect(env).toEqual({ CARGO_BUILD_JOBS: "3" });
});
