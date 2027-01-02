import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  chooseProductsHome,
  instructionsSuggestedIn,
  productEntriesOf,
  type ProductsServer,
  waitingInstructionsOf,
} from "./moorageProducts.ts";

const LINUX = EnvironmentId.make("linux");
const DEV = EnvironmentId.make("dev");
const WINDOWS = EnvironmentId.make("windows");

const server = (
  id: EnvironmentId,
  keepsProducts: boolean | null,
  more: Partial<ProductsServer> = {},
) =>
  ({
    id,
    keepsProducts,
    asks: null,
    starting: false,
    exampleWork: false,
    ...more,
  }) satisfies ProductsServer;

describe("chooseProductsHome", () => {
  it.each([
    {
      name: "the primary when it keeps them, over another that does",
      servers: [server(DEV, true, { exampleWork: true }), server(LINUX, true)],
      primary: DEV,
      remembered: LINUX,
      home: DEV,
    },
    {
      name: "the remembered one while it is away, not another that answered",
      servers: [
        server(WINDOWS, false),
        server(LINUX, null),
        server(DEV, true, { exampleWork: true }),
      ],
      primary: WINDOWS,
      remembered: LINUX,
      home: LINUX,
    },
    {
      name: "the main server the primary asks, over one used before",
      servers: [server(WINDOWS, false, { asks: LINUX }), server(DEV, true), server(LINUX, true)],
      primary: WINDOWS,
      remembered: DEV,
      home: LINUX,
    },
    {
      name: "the one that took over from the remembered one",
      servers: [server(DEV, false, { asks: LINUX }), server(LINUX, null)],
      primary: null,
      remembered: DEV,
      home: LINUX,
    },
    {
      name: "the primary while it restarts, when it was the one used",
      servers: [server(LINUX, null)],
      primary: LINUX,
      remembered: LINUX,
      home: LINUX,
    },
    {
      name: "nothing while a server is still connecting",
      servers: [server(DEV, true, { exampleWork: true }), server(LINUX, null, { starting: true })],
      primary: null,
      remembered: null,
      home: null,
    },
    {
      name: "a server without made-up Work over a dev version",
      servers: [server(DEV, true, { exampleWork: true }), server(LINUX, true)],
      primary: null,
      remembered: null,
      home: LINUX,
    },
  ])("chooses $name", ({ servers, primary, remembered, home }) => {
    expect(chooseProductsHome(servers, primary, remembered).home).toBe(home);
  });
});

describe("suggested instructions that wait", () => {
  const project = {
    product: "atlas",
    repository: "github.com/example/atlas",
    branch: "main",
    setup: "",
    checks: "",
    revision: 1,
  };
  const products = productEntriesOf(
    [
      {
        slug: "atlas",
        name: "Atlas",
        areas: [],
        projects: [{ ...project, slug: "atlas", name: "Atlas app" }],
        revision: 1,
      },
    ],
    null,
    0,
  );
  const threadId = ThreadId.make("plan");
  const here = { environmentId: LINUX, threadId };
  const there = { environmentId: WINDOWS, threadId };
  const waiting = waitingInstructionsOf(products, [
    { kind: "project", slug: "atlas", count: 2, suggestions: [{ id: 1, thread: here }, { id: 2 }] },
    { kind: "product", slug: "atlas", count: 1, suggestions: [{ id: 3, thread: there }] },
    { kind: "project", slug: "removed", count: 1, suggestions: [{ id: 4, thread: here }] },
  ]);

  it("tells a Product from its Project of the same slug, and leaves out a removed one", () => {
    expect(waiting.map(({ kind, name, product }) => [kind, name, product])).toEqual([
      ["project", "Atlas app", "atlas"],
      ["product", "Atlas", "atlas"],
    ]);
  });

  it("shows in the thread they came from, and not in its namesake on another computer", () => {
    const ids = (thread: typeof here) =>
      instructionsSuggestedIn(waiting, thread).map(({ id }) => id);
    expect(ids(here)).toEqual([1]);
    expect(ids(there)).toEqual([3]);
  });
});
