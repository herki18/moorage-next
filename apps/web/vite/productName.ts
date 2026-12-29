// oxlint-disable effecttsgo/node-builtin-import -- Vite plugin hooks run outside the Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { PRODUCT_NAME, RELEASE_REPOSITORY } from "@t3tools/shared/productName";
import type { Plugin } from "vite-plus";

// The fork renames the app at build time instead of in every message, so upstream's copy and its
// translation catalogs merge unchanged. Names of T3's own services (T3 Connect, T3 Chat, the T3
// team) stay, since they name what they are.
const UPSTREAM_PRODUCT_NAME = /\bT3 Code\b/g;
const UPSTREAM_PRODUCT_PREFIX =
  /\bT3 (?=(?:threads?|[Ss]erver|home|tool|system|process|operations|desktop|requests)\b)/g;
// The fork's own sample content says T3 Code where it means T3 Code.
const OWN_CONTENT = /\/client-runtime\/src\/moorageSample\w+\.ts(?:\?|$)/;
const SOURCE_MODULE = /\.(?:[cm]?[jt]sx?|json)(?:\?|$)/;

function renameProduct(text: string): string {
  return text
    .replace(UPSTREAM_PRODUCT_NAME, PRODUCT_NAME)
    .replace(UPSTREAM_PRODUCT_PREFIX, `${PRODUCT_NAME} `);
}

// The page for a failed start sends people to T3 Code: its bug form, its download page, and a triage
// command that installs T3 Code and reports to it. Put in at build time, like the name.
const BOOT_ERROR_PAGE = "/apps/web/src/lib/bootError.ts";
const BOOT_ERROR_REPLACEMENTS: ReadonlyArray<readonly [string, string]> = [
  [
    `const DOWNLOAD_URL = "https://t3.codes/download";`,
    `const DOWNLOAD_URL = "https://github.com/${RELEASE_REPOSITORY}/releases";`,
  ],
  [
    `const ISSUE_URL = "https://github.com/pingdotgg/t3code/issues/new";`,
    `const ISSUE_URL = "https://github.com/${RELEASE_REPOSITORY}/issues/new";`,
  ],
  [
    `    element("div", {}, [
      element("p", {
        textContent:
          "Run this on the computer that runs T3 Code. Your agent can check the local logs and help you file a bug report.",
      }),
      element("div", { id: "boot-error-command" }, [command, copyCommand]),
    ]),
`,
    "",
  ],
];

function bootErrorPlugin(): Plugin {
  const update = "T3 Code changed it: update apps/web/vite/productName.ts";
  let replaced = false;
  return {
    name: "moorage-next:boot-error",
    apply: (_config, { mode }) => mode !== "test",
    // Before the compiler, while the lines are as T3 Code wrote them.
    enforce: "pre",
    transform(code, id) {
      if (!id.replaceAll("\\", "/").replace(/\?.*$/, "").endsWith(BOOT_ERROR_PAGE)) return;
      let page = code;
      for (const [from, to] of BOOT_ERROR_REPLACEMENTS) {
        if (page.split(from).length !== 2) {
          throw new Error(`bootError.ts no longer has exactly one \`${from}\`. ${update}.`);
        }
        page = page.replace(from, () => to);
      }
      const left = /.*(?:pingdotgg|t3\.codes).*/.exec(page)?.[0].trim();
      if (left !== undefined) {
        throw new Error(`bootError.ts still leads to T3 Code with \`${left}\`. ${update}.`);
      }
      replaced = true;
      return { code: page, map: null };
    },
    generateBundle() {
      if (!replaced) this.error(`The build does not contain bootError.ts. ${update}.`);
    },
  };
}

export function productNamePlugin(): Plugin[] {
  return [bootErrorPlugin(), renamePlugin()];
}

function renamePlugin(): Plugin {
  return {
    name: "moorage-next:product-name",
    // Tests keep upstream's copy, which their assertions name.
    apply: (_config, { mode }) => mode !== "test",
    // After the GT compiler hashed each message, so translations keep matching their keys.
    enforce: "post",
    transform(code, id) {
      if (id.includes("/node_modules/") || !SOURCE_MODULE.test(id) || OWN_CONTENT.test(id)) return;
      const renamed = renameProduct(code);
      return renamed === code ? undefined : { code: renamed, map: null };
    },
    transformIndexHtml: { order: "post", handler: renameProduct },
    writeBundle(options) {
      if (!options.dir) return;
      const manifestPath = NodePath.join(options.dir, "manifest.webmanifest");
      if (!NodeFS.existsSync(manifestPath)) return;
      NodeFS.writeFileSync(manifestPath, renameProduct(NodeFS.readFileSync(manifestPath, "utf8")));
    },
  };
}
