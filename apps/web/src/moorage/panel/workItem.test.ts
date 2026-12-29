import { SAMPLE_PRODUCTS } from "@t3tools/client-runtime/moorage-sample-work";
import { expect, it } from "vite-plus/test";

import { nextStep, type Action } from "./workItem";

/** Each does what it says. Start only pretends, so an installed version must not offer it. */
const REAL: ReadonlyArray<Action> = [
  "accept",
  "reject",
  "work",
  "open-thread",
  "mark-done",
  "send-back",
];

it("offers only actions that work in an installed version", () => {
  const steps = SAMPLE_PRODUCTS.flatMap((product) =>
    product.projects.flatMap((entry) => {
      const project = { ...entry, revision: 1 };
      return project.items.map((row) => ({
        state: row.state,
        ...nextStep({ ...row, project }, false),
      }));
    }),
  );
  const offered = new Set(steps.flatMap(({ actions }) => actions));
  expect([...offered].filter((action) => !REAL.includes(action))).toEqual([]);
  expect(steps.filter(({ note }) => /\bStart\b/.test(note))).toEqual([]);
  expect(
    steps.find(({ state, actions }) => state === "accepted" && actions.length > 0),
  ).toMatchObject({ actions: ["work"] });
});
