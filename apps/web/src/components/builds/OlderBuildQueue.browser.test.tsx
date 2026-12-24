import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BuildsPageSnapshot } from "@t3tools/contracts/builds";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { AppRouteModal } from "../AppRouteModal";
import { OlderBuildQueueView } from "./OlderBuildQueue";

const environmentId = EnvironmentId.make("primary");
const knownProjects = [{ cwd: "/repo/moorage-next", name: "moorage-next" }] as const;
const emptySet: ReadonlySet<number> = new Set();

const sampleSnapshot: BuildsPageSnapshot = {
  type: "snapshot",
  state: "ok",
  mode: "paused",
  reason: "Releasing Moorage Next",
  changedAt: 1000,
  drainRemaining: 0,
  modeSaved: true,
  maxConcurrent: 2,
  memory: {
    totalBytes: 62 * 1024 * 1024 * 1024,
    availableBytes: 24 * 1024 * 1024 * 1024,
    freeForBuildsBytes: 17 * 1024 * 1024 * 1024,
    keepFreeBytes: 6 * 1024 * 1024 * 1024,
    buildsBytes: 5 * 1024 * 1024 * 1024,
  },
  builds: [
    {
      id: 1,
      requester: "thread-1",
      tool: "cargo",
      cwd: "/repo/moorage-next/native/build-shim",
      command: "cargo build --release",
      state: "building",
      why: "",
      askedAt: 1000,
      startedAt: 1500,
      estimateBytes: 4 * 1024 * 1024 * 1024,
      currentMemoryBytes: 5 * 1024 * 1024 * 1024,
      peakMemoryBytes: 5 * 1024 * 1024 * 1024,
      logBytes: 120,
      callerCount: 2,
    },
    {
      id: 2,
      requester: "you",
      tool: "cargo",
      cwd: "/repo/moorage-next",
      command: "cargo test",
      state: "waiting",
      why: "builds are held: Releasing Moorage Next",
      askedAt: 2000,
      estimateBytes: 4 * 1024 * 1024 * 1024,
      logBytes: 0,
      callerCount: 1,
    },
  ],
};

it("shows the queue read-only to guests without settings access (no Stop, Remove, or mode controls)", async () => {
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <AppRouteModal label="Builds">
        <OlderBuildQueueView
          environmentId={environmentId}
          page={sampleSnapshot}
          canControl={false}
          knownProjects={knownProjects}
          stoppingIds={emptySet}
          modeBusy={false}
          onStop={vi.fn()}
          onSetMode={vi.fn()}
        />
      </AppRouteModal>
    </RegistryContext.Provider>,
    { router: "/builds" },
  );

  await expect.element(screen.getByText("cargo build --release")).toBeVisible();
  await expect.element(screen.getByText("cargo test")).toBeVisible();
  await expect.element(screen.getByText("Releasing Moorage Next")).toBeVisible();

  await expect.element(screen.getByRole("button", { name: "Stop" })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Remove" })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("group", { name: "Queue mode" })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Resume" })).not.toBeInTheDocument();
});

it("shows Stop, Remove, and queue mode controls when permitted", async () => {
  const onStop = vi.fn();
  const onSetMode = vi.fn();

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <AppRouteModal label="Builds">
        <OlderBuildQueueView
          environmentId={environmentId}
          page={sampleSnapshot}
          canControl
          knownProjects={knownProjects}
          stoppingIds={emptySet}
          modeBusy={false}
          onStop={onStop}
          onSetMode={onSetMode}
        />
      </AppRouteModal>
    </RegistryContext.Provider>,
    { router: "/builds" },
  );

  await expect.element(screen.getByRole("button", { name: "Stop" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Remove" })).toBeVisible();
  await expect.element(screen.getByRole("group", { name: "Queue mode" })).toBeVisible();

  await screen.getByRole("button", { name: "Stop" }).click();
  expect(onStop).toHaveBeenCalledWith(1);

  await screen.getByRole("button", { name: "Resume" }).click();
  expect(onSetMode).toHaveBeenCalledWith("running");
});
