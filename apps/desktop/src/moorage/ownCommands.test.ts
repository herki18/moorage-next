// oxlint-disable effecttsgo/node-builtin-import -- Reads the committed catalogs as they are.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { withOwnCommands } from "@t3tools/shared/productName";
import { expect, it } from "vite-plus/test";

const catalogs = NodePath.join(import.meta.dirname, "../i18n/translations");

// T3 Code's words change with every sync, and each language has its own.
it("names no command of the official T3 Code in any language", () => {
  const advice = NodeFS.readdirSync(catalogs).flatMap((file) =>
    Object.values<unknown>(JSON.parse(NodeFS.readFileSync(NodePath.join(catalogs, file), "utf8")))
      .map((message) => (typeof message === "string" ? message : JSON.stringify(message)))
      .filter((message) => /(?:^|[`\s(])(?:npx )?t3(?:@\w+)?[`\s]/.test(message)),
  );
  expect(advice.length).toBeGreaterThan(0);
  expect(advice.map(withOwnCommands).filter((text) => /\bt3@|[`\s(]t3[`\s]/.test(text))).toEqual(
    [],
  );
});
