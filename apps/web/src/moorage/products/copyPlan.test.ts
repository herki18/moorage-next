import { expect, it } from "vite-plus/test";

import { planCopy, sendCopy, type CopyServer } from "./copyPlan";
import type { ProductEntry } from "./data";

const project = (name: string) => ({
  slug: name,
  name,
  repository: `github.com/example/${name}`,
  branch: "main",
  setup: "",
  checks: "",
});

it("sends the rest of an old browser's Product after a try that got only part of it over", async () => {
  const old = [
    { slug: "boat", name: "Boat", areas: [], projects: [project("hull"), project("sail")] },
  ];
  const held = new Map<string, Array<string>>();
  const away = new Set(["github.com/example/sail"]);
  const refused = (reason: string) => ({
    problem: reason,
    error: { _tag: "MoorageProductRejectedError", reason },
  });
  const server: CopyServer = {
    addProduct: async ({ name }) => {
      if (held.has(name)) return refused("name-taken");
      held.set(name, []);
      return { value: { slug: name } };
    },
    addProject: async ({ product, repository }) => {
      if (away.has(repository)) return { problem: "The server is away." };
      if (held.get(product)?.includes(repository)) return refused("repository-taken");
      held.get(product)?.push(repository);
      return { value: null };
    },
    readProduct: async (name) =>
      held.has(name)
        ? ({
            slug: name,
            name,
            areas: [],
            projects: [],
            goals: [],
            revision: 1,
          } satisfies ProductEntry)
        : undefined,
  };

  expect((await sendCopy(planCopy(old, []), server)).complete).toBe(false);
  away.clear();
  // The app has not read the Product it just made, so the server says that its name is taken.
  expect((await sendCopy(planCopy(old, []), server)).complete).toBe(true);
  expect([...held]).toEqual([["Boat", ["github.com/example/hull", "github.com/example/sail"]]]);
});
