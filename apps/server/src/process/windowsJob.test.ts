import * as NodeEvents from "node:events";

import { assert, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as SpawnWorker from "./SpawnWorker.ts";
import { openWindowsJobs, type WindowsJobs } from "./windowsJob.ts";
import { expectWindowsLaunch } from "./windowsLaunches.ts";

const MiB = 1024 ** 2;
const isSupported =
  HostProcess.Platform.defaultValue() === "win32" &&
  HostProcess.Architecture.defaultValue() === "x64";

/** Takes the MiB it is asked for, or says that it was refused. Its child holds stdout open. */
const PROGRAM = `
const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1e3)"], { stdio: ["ignore", "inherit", "ignore"] });
console.log(child.pid);
const kept = [];
process.stdin.on("data", (text) => {
  try { kept.push(Buffer.alloc(Number(text) * ${MiB}, 1)); console.log("taken"); }
  catch { console.log("refused"); }
});`;

/** Started as the server does it. By its first answer Node has a job of its own, for its child. */
const start = async (jobs: WindowsJobs, unit: string) => {
  const args = ["-e", PROGRAM];
  expectWindowsLaunch(
    { command: process.execPath, args, jobs: () => jobs.prepare(unit), failed: () => {} },
    Infinity,
  );
  const child = SpawnWorker.spawnPiped(process.execPath, args, {});
  const answer = async () =>
    String((await NodeEvents.EventEmitter.once(child.stdout, "data"))[0]).trim();
  const childPid = Number(await answer());
  const take = (mebibytes: number) => {
    child.stdin.write(String(mebibytes));
    return answer();
  };
  return { child, pid: child.pid!, childPid, take };
};

it.skipIf(!isSupported)(
  "holds agents to their own and the common limit, then ends all",
  async () => {
    const jobs = openWindowsJobs({ one: 600 * MiB, all: 800 * MiB });
    assert(jobs !== undefined);
    try {
      const [first, second] = await Promise.all([start(jobs, "first"), start(jobs, "second")]);
      // However late the server hears of them.
      const late = Infinity;
      expect(jobs.hold("first", first.pid, late)).toBe(true);
      expect(jobs.hold("second", second.pid, late)).toBe(true);
      expect(jobs.pids("first")).toEqual(expect.arrayContaining([first.pid, first.childPid]));

      expect(await first.take(800)).toBe("refused");
      expect(await first.take(400)).toBe("taken");
      expect(await second.take(500)).toBe("refused");
      const refusals = jobs.events().flatMap((event) => {
        if (event.type !== "refused") return [];
        event.program?.close();
        return [{ pid: event.pid, unit: event.unit, reached: event.reached }];
      });
      expect(refusals).toEqual([
        { pid: first.pid, unit: "first", reached: "agent" },
        { pid: second.pid, unit: "second", reached: "all-agents" },
      ]);

      expect(jobs.setLimits({ one: 700 * MiB, all: 1400 * MiB })).toBe(true);
      expect(await second.take(500)).toBe("taken");
      expect(jobs.memory().units.map(({ limitBytes }) => limitBytes)).toEqual([
        700 * MiB,
        700 * MiB,
      ]);

      // "close" waits for the children too, which hold the output open.
      const ended = [first, second].map(({ child }) =>
        NodeEvents.EventEmitter.once(child, "close"),
      );
      jobs.stop("first");
      await ended[0];
      expect(second.child.exitCode).toBe(null);
      jobs.close();
      await ended[1];
    } finally {
      jobs.close();
    }
  },
);
