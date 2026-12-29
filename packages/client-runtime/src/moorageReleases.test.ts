import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { releaseUrlIn } from "./moorageReleases.ts";
import { findServerUpdates, type UpdatableMachine } from "./updateServers.ts";

const server = (id: string, moorage: boolean): UpdatableMachine => ({
  environmentId: EnvironmentId.make(id),
  label: id,
  serverConfig: {
    environment: {
      serverVersion: "0.1.19-nightly.20261229.136",
      capabilities: {
        repositoryIdentity: true,
        serverSelfUpdate: "boot-service",
        ...(moorage ? { moorageArtifacts: true } : {}),
      },
    } as NonNullable<UpdatableMachine["serverConfig"]>["environment"],
  },
  connected: true,
  canMaintain: true,
  updateState: { status: "idle" },
});

describe("releases of the server's own product", () => {
  it("never offers a Moorage Next server T3 Code's release, which has a higher number", async () => {
    const newest: Record<string, string | null> = {
      "https://github.com/pingdotgg/t3code/releases.atom": "0.1.19-nightly.20261229.6992",
      "https://github.com/herki18/moorage-next/releases.atom": null,
    };
    const { plan } = await findServerUpdates([server("ours", true), server("theirs", false)], {
      findUpdate: async (_version, repository) =>
        newest[releaseUrlIn(repository, "https://github.com/pingdotgg/t3code/releases.atom")] ??
        null,
      errorText: String,
    });
    expect(plan.map(({ label, targetVersion }) => [label, targetVersion])).toEqual([
      ["theirs", "0.1.19-nightly.20261229.6992"],
    ]);
  });
});
