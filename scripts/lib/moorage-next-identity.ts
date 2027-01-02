import {
  DESKTOP_APP_ID,
  DESKTOP_COMMAND_NAME,
  DESKTOP_HOME_DIRECTORY,
  PRODUCT_NAME,
  RELEASE_REPOSITORY,
  SERVICE_NAME,
  withOwnCommands,
} from "@t3tools/shared/productName";

import {
  SSH_TUNNEL_FILE,
  SSH_TUNNEL_REPLACEMENTS,
  usesT3HomeOverSsh,
  type Replacement,
} from "./moorage-next-ssh.ts";

const CLI_RELEASE_FILE = "packages/shared/src/cliRelease.ts";
/** How to update by hand, and which `t3` command is ours beside T3 Code's. */
const INSTALL_HELP_URL = `https://github.com/${RELEASE_REPOSITORY}/blob/main/docs/user/update-refused.md`;

// Its message about a server that holds the data folder in WSL, which is not translated.
const WSL_HOME_OWNED =
  "Another T3 Code server is using this distro's T3 home, or an older background service is set up for it. Stop that server or pair with it, or try `t3 update` in the distro. If the older launcher cannot update, run `t3 service uninstall` and optionally reinstall with `t3 service install` from a current CLI in the distro. Use `npx t3@latest` if `t3` is missing or outdated, and pass `--base-dir` with the service's T3 home to each command.";

const DESKTOP_REPLACEMENTS: Readonly<Record<string, ReadonlyArray<Replacement>>> = {
  // The release address and this file's folder belong together: our server in T3 Code's folder would
  // open its live database.
  [SSH_TUNNEL_FILE]: SSH_TUNNEL_REPLACEMENTS,
  // After the translation, which is looked up by T3 Code's own words.
  "apps/desktop/src/backend/DesktopHomeOwner.ts": [
    [
      `import { m } from "../i18n/messages.ts";`,
      `import { m as translated } from "../i18n/messages.ts";
import { withOwnCommands } from "@t3tools/shared/productName";
const m = (message) => withOwnCommands(translated(message));`,
    ],
  ],
  "apps/desktop/src/wsl/DesktopWslBackend.ts": [[WSL_HOME_OWNED, withOwnCommands(WSL_HOME_OWNED)]],
};

// Without these, the server's own updater and background service belong to the official T3 Code:
// it would download T3 Code over the fork, and take over T3 Code's service and data folder. They
// are put in at build time so upstream's files, and the tests that name them, merge unchanged.
const REPLACEMENTS: Readonly<Record<string, ReadonlyArray<Replacement>>> = {
  [CLI_RELEASE_FILE]: [
    [
      `const CLI_RELEASE_REPOSITORY = "pingdotgg/t3code";`,
      `const CLI_RELEASE_REPOSITORY = "${RELEASE_REPOSITORY}";`,
    ],
  ],
  "apps/server/src/cloud/bootService.ts": [
    [`const BOOT_SERVICE_NAME = "t3code";`, `const BOOT_SERVICE_NAME = "${SERVICE_NAME}";`],
    [
      `BOOT_SERVICE_LAUNCHD_LABEL = "com.t3tools.t3code.service";`,
      `BOOT_SERVICE_LAUNCHD_LABEL = "${DESKTOP_APP_ID}.service";`,
    ],
    [
      `path.join(localAppData, "t3code", BOOT_SERVICE_TASK_FILE)`,
      `path.join(localAppData, "${SERVICE_NAME}", BOOT_SERVICE_TASK_FILE)`,
    ],
    [`"Description=T3 Code server"`, `"Description=${PRODUCT_NAME} server"`],
    [
      `<Description>T3 Code server</Description>`,
      `<Description>${PRODUCT_NAME} server</Description>`,
    ],
    [`systemctl --user status t3code.service`, `systemctl --user status ${SERVICE_NAME}.service`],
    [`"Library", "Logs", "T3Code",`, `"Library", "Logs", "${SERVICE_NAME}",`],
  ],
  // T3 Code's page for a refused update has people stop T3 Code's service.
  "packages/contracts/src/server.ts": [
    [
      `github.com/pingdotgg/t3code/blob/main/docs/user/updating.md#`,
      `github.com/${RELEASE_REPOSITORY}/blob/main/docs/user/update-refused.md#`,
    ],
  ],
  "apps/server/src/serviceLauncher.ts": [
    [
      `NodePath.win32.join(localAppData, "t3code", unitName)`,
      `NodePath.win32.join(localAppData, "${SERVICE_NAME}", unitName)`,
    ],
    ["`t3code-${domain}-${userName}`", `\`${SERVICE_NAME}-\${domain}-\${userName}\``],
  ],
  "apps/server/src/cli/update.ts": [[`"/t3code.service"`, `"/${SERVICE_NAME}.service"`]],
  // These have people install T3 Code, on the computer that runs our service.
  "apps/server/src/serverOwnership.ts": [
    ["A T3 Code server already owns", `A ${PRODUCT_NAME} server already owns`],
    ["The T3 Code background service", `The ${PRODUCT_NAME} background service`],
    ["A T3 Code background service", `A ${PRODUCT_NAME} background service`],
    [
      ", and use \\`npx t3@latest\\` if \\`t3\\` is not installed or is outdated.",
      `. If \\\`t3\\\` is not installed or is outdated, follow ${INSTALL_HELP_URL}.`,
    ],
  ],
  "apps/server/src/cloud/servicePreflight.ts": [
    [
      "install this exact CLI: \\`curl -fsSL https://t3.codes/install.sh | T3CODE_VERSION=${version} sh\\`.",
      `install ${PRODUCT_NAME} again, as ${INSTALL_HELP_URL} says.`,
    ],
    [
      "Check that \\`t3 --version\\` prints ${version} and that \\`which -a t3\\` lists no older t3 (such as an npm or nvm install) first, then run \\`~/.local/bin/t3 service install\\` (the installer's default path).",
      "On a computer that also has T3 Code, plain \\`t3\\` and \\`~/.local/bin/t3\\` are T3 Code's, so do not use them for this.",
    ],
  ],
  "apps/server/src/os-jank.ts": [
    [
      `join(yield* HostProcess.HomeDirectory, ".t3")`,
      `join(yield* HostProcess.HomeDirectory, "${DESKTOP_HOME_DIRECTORY}")`,
    ],
  ],
  // build-release.sh gives the file this name.
  "apps/server/src/resourceTelemetry/ResourceMonitorBinary.ts": [
    [`"t3-resource-monitor.exe"`, `"${DESKTOP_COMMAND_NAME}-resource-monitor.exe"`],
  ],
  "apps/server/src/cli/browser.ts": [
    [`path.join(home, ".t3")`, `path.join(home, "${DESKTOP_HOME_DIRECTORY}")`],
  ],
  ...DESKTOP_REPLACEMENTS,
};

const sourceFileOf = (id: string) => {
  const path = id.replaceAll("\\", "/").replace(/\?.*$/, "");
  return Object.keys(REPLACEMENTS).find((file) => path.endsWith(`/${file}`));
};

/**
 * Gives a build Moorage Next's identity. It fails rather than leave one of upstream's names in:
 * when a line above is gone from its file, or a file in `required` is not part of the build.
 */
export function moorageNextIdentityPlugin(input: { readonly required: ReadonlyArray<string> }) {
  const seen = new Set<string>();
  let isApp = false;
  return {
    name: "moorage-next:identity",
    transform(code: string, id: string) {
      isApp ||= /[\\/](?:apps|packages)[\\/][^\\/]+[\\/]src[\\/]/.test(id);
      const file = sourceFileOf(id);
      if (file === undefined) return;
      let replaced = code;
      for (const [from, to, times = 1] of REPLACEMENTS[file] ?? []) {
        if (replaced.split(from).length !== times + 1) {
          throw new Error(
            `${file} no longer has \`${from}\` exactly ${times} time(s). T3 Code changed it: update the list in scripts/lib/${file === SSH_TUNNEL_FILE ? "moorage-next-ssh.ts" : "moorage-next-identity.ts"}, or this build would use the official T3 Code's releases, service or data.`,
          );
        }
        replaced = replaced.replaceAll(from, () => to);
      }
      if (file === SSH_TUNNEL_FILE && usesT3HomeOverSsh(replaced)) {
        throw new Error(
          `${file} uses T3 Code's data folder in a new place. Give it Moorage Next's in scripts/lib/moorage-next-ssh.ts, or the desktop app would open T3 Code's data over SSH.`,
        );
      }
      seen.add(file);
      return { code: replaced, map: null };
    },
    buildEnd(error?: Error) {
      // A test of T3 Code's bundles a stand-in, outside the repository, with the desktop's settings.
      if (error !== undefined || !isApp) return;
      const missing = input.required.filter((file) => !seen.has(file));
      if (missing.length > 0) {
        throw new Error(
          `This build does not contain ${missing.join(", ")}, where Moorage Next's identity goes in. T3 Code moved it: update scripts/lib/moorage-next-identity.ts.`,
        );
      }
    },
  };
}

/** The bootstrap holds only the service launcher; the rest of the server is in its own bundle. */
export const BOOTSTRAP_IDENTITY_FILES = ["apps/server/src/serviceLauncher.ts"];
export const SERVER_IDENTITY_FILES = Object.keys(REPLACEMENTS).filter(
  (file) => !(file in DESKTOP_REPLACEMENTS),
);
/** The main process, which also runs the server's releases on computers added over SSH. */
export const DESKTOP_IDENTITY_FILES = [CLI_RELEASE_FILE, ...Object.keys(DESKTOP_REPLACEMENTS)];
/** The part of it that does so. */
export const SSH_IDENTITY_FILES = [CLI_RELEASE_FILE, SSH_TUNNEL_FILE];
