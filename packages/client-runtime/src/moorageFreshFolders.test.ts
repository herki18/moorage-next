import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";

import { freshFolderEnvMode } from "./moorageFreshFolders.ts";
import { productEntriesOf } from "./moorageProducts.ts";

const environmentId = EnvironmentId.make("linux");
const folder = (id: string, canonicalKey: string | null) => ({
  environmentId,
  id: ProjectId.make(id),
  repositoryIdentity:
    canonicalKey === null
      ? null
      : {
          canonicalKey,
          locator: {
            source: "git-remote" as const,
            remoteName: "origin",
            remoteUrl: `https://${canonicalKey}`,
          },
        },
});
const products = productEntriesOf(
  [
    {
      slug: "engine",
      name: "Engine",
      areas: [],
      revision: 1,
      projects: ["ui", "core"].map((name) => ({
        slug: name,
        name,
        product: "engine",
        repository: `github.com/me/${name}`,
        branch: "main",
        setup: "",
        checks: "",
        revision: 1,
        defaultCheckouts: [
          { environmentId, projectId: ProjectId.make(`${name}-clone`), workspaceRoot: "/code" },
        ],
        forgottenCheckouts: [{ environmentId, projectId: ProjectId.make(`${name}-old`) }],
      })),
    },
  ],
  null,
  0,
);

describe("freshFolderEnvMode", () => {
  const config = {
    environment: { capabilities: { moorageFreshFolders: true } },
    settings: DEFAULT_SERVER_SETTINGS,
  };

  it("gives a folder of its own to new threads of a Project's code alone", () => {
    const modeOf = (entry: ReturnType<typeof folder>, settings = config.settings) =>
      freshFolderEnvMode({ ...config, settings }, entry, products, "local");

    expect(modeOf(folder("found", "github.com/me/ui"))).toBe("worktree");
    // Still being cloned, so nothing says yet which repository it is.
    expect(modeOf(folder("core-clone", null))).toBe("worktree");
    expect(modeOf(folder("other", "github.com/me/notes"))).toBe("local");
    expect(modeOf(folder("ui-old", "github.com/me/ui"))).toBe("local");

    const ui = folder("found", "github.com/me/ui");
    expect(modeOf(ui, { ...config.settings, freshFolderPerThread: false })).toBe("local");
    // A default somebody chose for the computer stands.
    expect(modeOf(ui, { ...config.settings, defaultThreadEnvMode: "local" })).toBe("local");
    expect(freshFolderEnvMode({ settings: config.settings }, ui, products, "local")).toBe("local");
  });
});
