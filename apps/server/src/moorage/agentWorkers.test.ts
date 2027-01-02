import { expect, it } from "@effect/vitest";

import {
  agentWorkers,
  agentWorkersForSharedProcess,
  applyAgentWorkers,
  isAgentOnlyVariable,
  keepDotnetOffPath,
  withCurrentAgentWorkers,
} from "./agentWorkers.ts";

it("limits what agents inherit, without touching a number the owner set", () => {
  const env: NodeJS.ProcessEnv = { RUST_TEST_THREADS: "3" };
  applyAgentWorkers(env, agentWorkers(null, 24));
  expect(env).toMatchObject({ DOTNET_PROCESSOR_COUNT: "6", RUST_TEST_THREADS: "3" });
  expect(isAgentOnlyVariable("DOTNET_PROCESSOR_COUNT")).toBe(true);
  expect(isAgentOnlyVariable("RUST_TEST_THREADS")).toBe(false);

  applyAgentWorkers(env, agentWorkers(4, 24));
  expect(env.DOTNET_PROCESSOR_COUNT).toBe("4");

  applyAgentWorkers(env, agentWorkers(0, 24));
  expect(env).toEqual({ RUST_TEST_THREADS: "3" });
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
  expect(changed.args).toContain("DOTNET_PROCESSOR_COUNT=2");
  expect(changed.args.join(" ")).not.toContain("RUST_TEST_THREADS");
  expect(changed.args.slice(-2)).toEqual(["/bin/agent", "run"]);

  applyAgentWorkers(server, undefined);
  expect(withCurrentAgentWorkers(launch, server, copy).args.slice(0, 2)).toEqual([
    "-u",
    "MOORAGE_AGENT_WORKERS",
  ]);

  // Codex can't remove a variable for one thread, so no limit is every thread of the processor.
  applyAgentWorkers(server, 3);
  expect(agentWorkersForSharedProcess().DOTNET_PROCESSOR_COUNT).toBe("3");
  applyAgentWorkers(server, undefined);
  expect(Number(agentWorkersForSharedProcess().DOTNET_PROCESSOR_COUNT)).toBeGreaterThan(0);
});

it("keeps agents' .NET folders out of the owner's PATH on Windows, unless the owner chose", () => {
  const name = "DOTNET_ADD_GLOBAL_TOOLS_TO_PATH";
  const after = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => {
    keepDotnetOffPath(env, platform);
    return [env[name], isAgentOnlyVariable(name)];
  };
  expect(after({}, "win32")).toEqual(["false", true]);
  expect(after({ [name]: "true" }, "win32")).toEqual(["true", false]);
  expect(after({}, "linux")).toEqual([undefined, false]);
});
