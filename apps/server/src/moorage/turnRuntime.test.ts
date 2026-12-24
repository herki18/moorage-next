// oxlint-disable effecttsgo/node-builtin-import -- the subject places files.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";

import { buildServiceBinDir } from "./buildServiceRuntime.ts";
import { placeTurn, turnBinDir } from "./turnRuntime.ts";

it("places turn from the release, updates it, and keeps it when a release has none", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "turn-runtime-"));
  try {
    const release = NodePath.join(root, "release");
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
    const placed = () => NodeFSP.readFile(NodePath.join(turnBinDir(root), "turn"), "utf8");
    await NodeFSP.mkdir(release);
    expect(await placeTurn(env, root, release)).toBe(false);
    expect(env.PATH).toBe("/usr/bin");

    for (const version of ["one", "two"]) {
      await NodeFSP.writeFile(NodePath.join(release, "turn"), version);
      expect(await placeTurn(env, root, release)).toBe(true);
      expect(await placed()).toBe(version);
    }
    const older = NodePath.join(buildServiceBinDir(root), "turn");
    await expect(NodeFSP.lstat(older)).rejects.toThrow();
    await NodeFSP.mkdir(buildServiceBinDir(root), { recursive: true });
    await NodeFSP.rm(NodePath.join(release, "turn"));
    expect(await placeTurn(env, root, release)).toBe(true);
    expect(await placed()).toBe("two");
    expect(await NodeFSP.readFile(older, "utf8")).toBe("two");
    expect(env.PATH).toBe(`${turnBinDir(root)}${NodePath.delimiter}/usr/bin`);
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});
