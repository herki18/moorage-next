import { expect, it } from "@effect/vitest";

import {
  agentWorkers,
  agentWorkersForSharedProcess,
  applyAgentWorkers,
  isAgentWorkerVariable,
  withCurrentAgentWorkers,
} from "./agentWorkers.ts";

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

it("starts an agent with the present number, whatever its provider copied earlier", () => {
  const server: NodeJS.ProcessEnv = {};
  const launch = { command: "/bin/agent", args: ["run"] };
  applyAgentWorkers(server, 6);
  const copy = { ...server, RUST_TEST_THREADS: "9" };
  expect(withCurrentAgentWorkers(launch, server, copy)).toBe(launch);

  applyAgentWorkers(server, 2);
  const changed = withCurrentAgentWorkers(launch, server, copy);
  expect(changed.command).toBe("/usr/bin/env");
  expect(changed.args).toContain("VITEST_MAX_WORKERS=2");
  expect(changed.args.join(" ")).not.toContain("RUST_TEST_THREADS");
  expect(changed.args.slice(-2)).toEqual(["/bin/agent", "run"]);

  applyAgentWorkers(server, undefined);
  expect(withCurrentAgentWorkers(launch, server, copy).args.slice(0, 2)).toEqual([
    "-u",
    "VITEST_MAX_WORKERS",
  ]);

  // Codex can't remove a variable for one thread, so no limit is every thread of the processor.
  applyAgentWorkers(server, 3);
  expect(agentWorkersForSharedProcess().VITEST_MAX_WORKERS).toBe("3");
  applyAgentWorkers(server, undefined);
  expect(Number(agentWorkersForSharedProcess().VITEST_MAX_WORKERS)).toBeGreaterThan(0);
});
