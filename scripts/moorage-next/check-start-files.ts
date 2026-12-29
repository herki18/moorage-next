#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A plain check that runs after the web build.
/**
 * Fails when the made-up Work Items of a dev version are in a file the web app loads at its start.
 * T3 Code's verify-eager-chunks.ts counts those files, but does not look into them.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as Effect from "effect/Effect";

import { eagerChunkFiles } from "../../apps/web/scripts/verify-eager-chunks.ts";
import { SAMPLE_PRODUCTS } from "../../packages/client-runtime/src/moorageSampleWork.ts";

const dist = NodeURL.fileURLToPath(new URL("../../apps/web/dist/", import.meta.url));
const read = (file: string) => NodeFS.readFileSync(NodePath.join(dist, file), "utf8");
const manifest: Record<string, { file: string; imports?: string[] }> = JSON.parse(
  read(".vite/manifest.json"),
);
const titles = SAMPLE_PRODUCTS.flatMap(({ projects }) =>
  projects.flatMap(({ items }) => items.map(({ title }) => title)),
);
const holding = (files: ReadonlyArray<string>) =>
  files.filter((file) => {
    const code = read(file);
    return titles.some((title) => code.includes(title));
  });

const start = await Effect.runPromise(eagerChunkFiles(manifest));
const found = holding(start);
const scripts = Object.values(manifest)
  .map(({ file }) => file)
  .filter((file) => file.endsWith(".js"));
if (found.length > 0) {
  console.error(
    `The app loads the made-up Work Items at its start, in ${found.join(", ")}. Take types and helpers from moorageWorkShapes.ts, not from moorageSampleWork.ts.`,
  );
  process.exitCode = 1;
} else if (holding(scripts).length === 0) {
  console.error(
    "No file of the build holds the made-up Work Items, where browserCopy.ts should have them, so this check would miss them. If browserCopy.ts is gone, remove this check too.",
  );
  process.exitCode = 1;
} else console.log(`None of the ${start.length} files at the start holds the made-up Work Items.`);
