// oxlint-disable effecttsgo/node-builtin-import -- holds real processes in real Windows jobs.
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as SpawnWorker from "../../process/SpawnWorker.ts";
import { openWindowsJobs, type WindowsJobs } from "./windowsJobs.ts";
import {
  offerWindowsLaunch,
  windowsLaunchEnvironment,
  withdrawWindowsLaunch,
} from "../../process/windowsLaunches.ts";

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

const spawnFor = (
  jobs: WindowsJobs,
  unit: string,
  command: string,
  args: ReadonlyArray<string>,
  options: Parameters<typeof SpawnWorker.spawnPiped>[2] = {},
) => {
  offerWindowsLaunch(unit, () => jobs.prepare(unit) ?? { jobs: [], settled: () => {} });
  const env = { ...process.env, ...windowsLaunchEnvironment(unit) };
  return SpawnWorker.spawnPiped(command, args, { ...options, env });
};
const once = async (emitter: NodeEvents.EventEmitter, event: string) =>
  (await NodeEvents.EventEmitter.once(emitter, event))[0];

/** Started as the server does it. By its first answer Node has a job of its own, for its child. */
const start = async (jobs: WindowsJobs, unit: string) => {
  const child = spawnFor(jobs, unit, process.execPath, ["-e", PROGRAM]);
  const answer = async () => String(await once(child.stdout, "data")).trim();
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
      expect(jobs.hold("first", first.pid, late)).toBe("early");
      expect(jobs.hold("second", second.pid, late)).toBe("early");
      expect(jobs.pids("first")).toEqual(expect.arrayContaining([first.pid, first.childPid]));

      expect(await first.take(800)).toBe("refused");
      expect(await first.take(400)).toBe("taken");
      expect(await second.take(500)).toBe("refused");
      const refusals = jobs.events().flatMap((event) => {
        if (event.type !== "refused") return [];
        event.program?.close();
        // The second is refused what the first holds.
        expect(event.largest?.bytes).toBeGreaterThan(400 * MiB);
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

      expect(jobs.end("second", first.pid)).toBe(false);
      expect(jobs.end("first", first.childPid)).toBe(true);

      // "close" waits for the children too, which hold the output open.
      const ended = [first, second].map(({ child }) => once(child, "close"));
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

it.skipIf(!isSupported)("puts each of six agents behind a .cmd in its own jobs", async () => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-windows-job-"));
  const script = NodePath.join(folder, "agent.cjs");
  NodeFS.writeFileSync(script, `console.log(process.env.MOORAGE_AGENT_UNIT); ${PROGRAM}`);
  const shim = NodePath.join(folder, "claude.cmd");
  NodeFS.writeFileSync(shim, `@"${process.execPath}" "${script}" %*\r\n`);
  const units = ["a", "b", "c", "d", "e", "f"];
  const line = [`"${shim}"`, "--version", "claude"].join(" ");
  // Not an agent, though it looks like one.
  const stranger = SpawnWorker.spawnPiped(line, [], { shell: true });
  const strangerEnd = once(stranger, "close");
  try {
    await once(stranger.stdout, "data");
    for (const round of [1, 2, 3]) {
      const jobs = openWindowsJobs({ one: 600 * MiB, all: 4000 * MiB });
      assert(jobs !== undefined);
      const agents = units.map((unit) => ({
        unit,
        child: spawnFor(jobs, unit, line, [], { shell: true }),
      }));
      try {
        const answers = await Promise.all(agents.map(({ child }) => once(child.stdout, "data")));
        // The program doesn't get to see how it was matched.
        expect(answers.map((text) => String(text).split("\n")[0])).toEqual(
          units.map(() => "undefined"),
        );
        for (const { unit, child } of agents) {
          expect([round, jobs.hold(unit, child.pid!, Infinity)]).toEqual([round, "early"]);
          expect(units.filter((one) => jobs.pids(one).includes(child.pid!))).toEqual([unit]);
          expect(jobs.pids(unit)).not.toContain(stranger.pid);
        }
        const [first, ...others] = agents;
        const closed = once(first!.child, "close");
        jobs.stop("a");
        await closed;
        expect(others.map(({ child }) => child.exitCode)).toEqual(others.map(() => null));
        const othersEnd = others.map(({ child }) => once(child, "close"));
        jobs.close();
        await Promise.all(othersEnd);
      } catch (error) {
        // Only here: it goes by pid, and one that is late could hit a program of the next round.
        for (const { child } of agents) child.kill();
        throw error;
      } finally {
        jobs.close();
      }
    }
    expect(stranger.exitCode).toBe(null);
  } finally {
    stranger.kill();
    await strangerEnd;
    units.forEach(withdrawWindowsLaunch);
    NodeFS.rmSync(folder, { recursive: true, force: true });
  }
});

it.skipIf(!isSupported)("ends an agent that is stopped while it starts, and no other", async () => {
  const jobs = openWindowsJobs({ one: 600 * MiB, all: 4000 * MiB });
  assert(jobs !== undefined);
  const stopped = spawnFor(jobs, "stopped", process.execPath, ["-e", PROGRAM]);
  try {
    jobs.stop("stopped");
    // Its job would come next in line for a handle that was closed too early.
    const failing = jobs.prepare("next");
    assert(failing !== undefined);
    const next = await start(jobs, "next");
    // Another start for the same agent, before the server holds it.
    failing.settled(false);
    if (stopped.exitCode === null) await once(stopped, "close");
    expect(next.child.exitCode).toBe(null);
    expect(jobs.pids("next")).toContain(next.pid);
  } finally {
    stopped.kill();
    jobs.close();
  }
});
