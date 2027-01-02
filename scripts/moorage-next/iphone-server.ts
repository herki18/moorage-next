#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-console-in-effect, effecttsgo/crypto-random-uuid, effecttsgo/crypto-random-uuid-in-effect -- A command for one throwaway server on this machine.
/**
 * A throwaway server for the iPhone pictures: the example data, and an update that waits for the
 * thread at work while a message waits for the update. Nothing is ever downloaded or installed.
 * `node scripts/moorage-next/iphone-server.ts <new folder> <port> <pairing links>` writes `links`
 * into the folder once all of it is there, and runs until it is stopped.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import {
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_LAUNCHER_PROTOCOL,
  type ServiceLauncherContext,
} from "../../apps/server/src/cloud/serviceProtocol.ts";
import serverPackage from "../../apps/server/package.json" with { type: "json" };
import { run, ScenarioError } from "../scenarios/shell.ts";
import { makeState, rpcClient, runPromise } from "../scenarios/t3.ts";

const REPO = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../..");
const STOPPED_THREAD = "Projects from a link";
const HELD_THREAD = "Review of the share links";

const [folder, port, devices] = process.argv.slice(2);
if (!folder || !port || !devices) throw new Error("Name a new folder, a port and how many links.");
NodeFS.mkdirSync(folder, { recursive: false });
const home = NodeFS.realpathSync(folder);
const origin = `http://127.0.0.1:${port}`;
const nextVersion = serverPackage.version.replace(/\d+$/, (patch) => String(Number(patch) + 1));

// The runtime the server would download: it only says that it could run here.
const runtime = NodePath.join(home, "runtime/versions", nextVersion);
NodeFS.mkdirSync(runtime, { recursive: true });
const answer = {
  status: "ready",
  version: nextVersion,
  launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
};
NodeFS.writeFileSync(
  NodePath.join(runtime, "t3"),
  `#!/bin/sh\ncase "$1" in\n  __service-preflight) echo '${JSON.stringify(answer)}' ;;\n  *) echo "${nextVersion}" ;;\nesac\n`,
  { mode: 0o755 },
);
NodeFS.writeFileSync(NodePath.join(runtime, ".install-complete"), nextVersion);
NodeFS.mkdirSync(NodePath.join(home, "userdata"));
NodeFS.writeFileSync(
  NodePath.join(home, "userdata/settings.json"),
  // Longer than the pictures take, so the update never starts.
  JSON.stringify({ automaticServerUpdates: false, updateDrainLimitMinutes: 120 }),
);

const releases = `const real = globalThis.fetch;
globalThis.fetch = (input, init) =>
  /^https:\\/\\/api\\.github\\.com\\/repos\\/[^?]*\\/releases\\b/.test(String(input?.url ?? input))
    ? Promise.resolve(Response.json([{ tag_name: "v${nextVersion}", draft: false }]))
    : real(input, init);`;
const context: ServiceLauncherContext = {
  protocol: SERVICE_LAUNCHER_PROTOCOL,
  childVersion: serverPackage.version,
};
const inherited = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("T3")),
);
const log = NodeFS.openSync(NodePath.join(home, "server.log"), "a");
const server = NodeChildProcess.spawn(
  process.execPath,
  [
    "--import",
    `data:text/javascript,${encodeURIComponent(releases)}`,
    "apps/server/src/bin.ts",
    "serve",
    "--no-browser",
    "--host=127.0.0.1",
    `--port=${port}`,
    `--base-dir=${home}`,
    // Only a server with a dev address has the Replay agent and example Work. Nothing answers there.
    "--dev-url=http://127.0.0.1:9",
    home,
  ],
  {
    cwd: REPO,
    env: {
      ...inherited,
      DO_NOT_TRACK: "1",
      T3CODE_MOORAGE_PRODUCTS: "true",
      T3_DEV_REPLAY_MAX_DELAY_MS: "20",
      [SERVICE_LAUNCHER_CONTEXT_ENV]: JSON.stringify(context),
    },
    // A server believes it has a launcher only when it can talk to it.
    stdio: ["ignore", log, log, "ipc"],
  },
);
const stop = () => void server.kill("SIGTERM");
process.on("SIGTERM", stop).on("SIGINT", stop);
server.on("exit", (code) => process.exit(code ?? 0));

const prepare = Effect.gen(function* () {
  // Written once the server listens; the example data starts from it.
  yield* Effect.suspend(() =>
    NodeFS.existsSync(NodePath.join(home, "userdata/server-runtime.json"))
      ? Effect.void
      : Effect.fail(new ScenarioError({ message: "The server did not start." })),
  ).pipe(Effect.retry({ schedule: Schedule.spaced("500 millis"), times: 240 }));
  yield* run(process.execPath, ["scripts/moorage-next/example-data.ts", home], {
    cwd: REPO,
    echo: true,
  });
  const client = yield* rpcClient(home, origin);
  const { environmentId, label } = (yield* client["server.getConfig"]({})).environment;
  const { cli } = makeState(home);

  // The server looks for a release a minute after it started.
  yield* client["server.subscribeUpdateStatus"]({}).pipe(
    Stream.filter((status) => status.availableVersion === nextVersion),
    Stream.runHead,
    Effect.timeout("3 minutes"),
  );
  const drained = yield* client["server.startUpdateDrain"]({});
  const stopped = drained.runningTurns.find((turn) => turn.threadTitle === STOPPED_THREAD);
  if (drained.phase !== "draining" || !stopped) throw new Error(`The update is ${drained.phase}.`);

  const dispatch = client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand];
  const commandId = () => CommandId.make(crypto.randomUUID());
  yield* dispatch({
    type: "run.interrupt",
    commandId: commandId(),
    threadId: stopped.threadId,
    runId: stopped.runId,
  });
  const database = new NodeSqlite.DatabaseSync(NodePath.join(home, "userdata/statev2.sqlite"), {
    readOnly: true,
  });
  const found = database
    .prepare("SELECT thread_id FROM orchestration_v2_projection_threads WHERE title = ?")
    .get(HELD_THREAD) as { thread_id: string };
  database.close();
  const threadId = ThreadId.make(found.thread_id);
  yield* dispatch({
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: commandId(),
    threadId,
    messageId: MessageId.make(crypto.randomUUID()),
    // As `/delegate` writes it, so the pictures show its chip.
    text: "Let 2 × model:devReplay/wayfarer-review look at what a friend sees when the link has ended.",
    attachments: [],
    modelSelection: { instanceId: ProviderInstanceId.make("devReplay"), model: "wayfarer-review" },
    dispatchMode: { type: "start_immediately" },
  });
  const held = yield* client["server.subscribeUpdateStatus"]({}).pipe(
    Stream.filter(
      ({ drain, waiting }) =>
        drain?.finished.length === 1 && waiting.some((item) => item.threadId === threadId),
    ),
    Stream.runHead,
    Effect.timeout("30 seconds"),
  );
  const status = Option.getOrThrow(held);
  console.log(`✓ ${status.runningTurns.length} at work, ${status.waiting.length} waiting`);

  const links = yield* Effect.forEach(Array.from({ length: Number(devices) }), () =>
    cli(["auth", "pairing", "create", "--base-url", origin, "--ttl", "2h", "--json"]).pipe(
      Effect.map(({ stdout }) => (JSON.parse(stdout) as { pairUrl: string }).pairUrl),
    ),
  );
  // Written whole, since the pictures wait for it.
  const file = NodePath.join(home, "links");
  NodeFS.writeFileSync(`${file}.new`, `${[environmentId, label, threadId, ...links].join("\n")}\n`);
  NodeFS.renameSync(`${file}.new`, file);
});

await runPromise(prepare.pipe(Effect.scoped)).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
  stop();
});
