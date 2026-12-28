import {
  DESKTOP_HOME_DIRECTORY,
  NO_RELEASE_VERSION,
  PRODUCT_NAME,
  RELEASE_REPOSITORY,
  SERVICE_NAME,
} from "@t3tools/shared/productName";

/** What to find in a file, what to put there, and how often it is there when that is not once. */
export type Replacement = readonly [from: string, to: string, times?: number];

/** The scripts the desktop app runs on a computer added over SSH. */
export const SSH_TUNNEL_FILE = "packages/ssh/src/tunnel.ts";

/** Shell code as it is written inside one of that file's template strings. */
const templateText = (shell: string) => shell.replace(/[\\`]|\$\{/g, "\\$&");

// The folder of the installed background service, as its unit or else install.sh names it. Without
// one, the folder a Moorage Next desktop app on that computer uses.
const UNIT = `systemd/user/${SERVICE_NAME}.service`;
const FIND_HOME = templateText(
  String.raw`MOORAGE_HOME="$(sed -n 's/^Environment=T3CODE_HOME=//p' "${"${XDG_CONFIG_HOME:-$HOME/.config}"}/${UNIT}" "$HOME/.config/${UNIT}" 2>/dev/null | head -n 1 | sed 's/^"\(.*\)"$/\1/; s/%%/%/g')"
[ -e "$MOORAGE_HOME" ] || [ -L "$MOORAGE_HOME" ] || MOORAGE_HOME="$HOME/.local/share/moorage-next/home"
[ -e "$MOORAGE_HOME" ] || [ -L "$MOORAGE_HOME" ] || MOORAGE_HOME="$HOME/${DESKTOP_HOME_DIRECTORY}"`,
);

// The app asks for the newest release, and they come several times a day. A server that runs, or that
// the background service starts, keeps its version, or connecting would install Moorage Next again
// and stop the agents at work.
const FIND_VERSION = templateText(
  String.raw`moorage_read() {
  grep -o "\"$2\": *[^,}]*" "$1" 2>/dev/null | head -n 1 | sed 's/^[^:]*: *//; s/"//g'
}
moorage_use() {
  [ -n "$1" ] && [ -x "$MOORAGE_HOME/runtime/versions/$1/t3" ] &&
    [ "$(cat "$MOORAGE_HOME/runtime/versions/$1/.install-complete" 2>/dev/null)" = "$1" ] &&
    T3_ARCHIVE_VERSION="$1"
}
MOORAGE_RUNNING="$MOORAGE_HOME/userdata/server-runtime.json"
if kill -0 "$(moorage_read "$MOORAGE_RUNNING" pid)" 2>/dev/null &&
  moorage_use "$(moorage_read "$MOORAGE_RUNNING" serverVersion)"; then
  :
elif moorage_use "$(moorage_read "$MOORAGE_HOME/runtime/service-state.json" activeVersion)"; then
  :
elif [ "$T3_ARCHIVE_VERSION" = "${NO_RELEASE_VERSION}" ]; then
  for MOORAGE_INSTALLED in $(ls -t "$MOORAGE_HOME/runtime/versions" 2>/dev/null); do
    if moorage_use "$MOORAGE_INSTALLED"; then break; fi
  done
fi
if [ "$T3_ARCHIVE_VERSION" = "${NO_RELEASE_VERSION}" ]; then
  printf '${PRODUCT_NAME} is not installed on this computer, and the desktop app found no release for Linux x64 on https://github.com/${RELEASE_REPOSITORY}/releases. Check that the app can open that page, then try again.\n' >&2
  exit 1
fi`,
);

export const SSH_TUNNEL_REPLACEMENTS: ReadonlyArray<Replacement> = [
  [`STATE_DIR="$HOME/.t3/ssh-launch/`, `${FIND_HOME}\nSTATE_DIR="$MOORAGE_HOME/ssh-launch/`, 4],
  [`DEFAULT_SERVER_HOME="$HOME/.t3"`, `DEFAULT_SERVER_HOME="$MOORAGE_HOME"`, 2],
  [
    `if [ -L "$HOME/.t3" ] && [ ! -e "$HOME/.t3" ]; then`,
    `if [ -L "$MOORAGE_HOME" ] && [ ! -e "$MOORAGE_HOME" ]; then`,
  ],
  [
    `(cd "$HOME" && mkdir -p "$(readlink .t3)")`,
    `(cd "$(dirname "$MOORAGE_HOME")" && mkdir -p "$(readlink "$MOORAGE_HOME")")`,
  ],
  [`"$HOME/.t3/runtime/versions`, `"$MOORAGE_HOME/runtime/versions`, 4],
  // Every program the scripts start goes through the runner. The login shell there can name T3 Code's
  // folder in T3CODE_HOME, which the server would hand on to its agents and their commands.
  [
    `T3_NODE_SCRIPT_PATH=@@T3_NODE_SCRIPT_PATH@@`,
    `${FIND_HOME}\nexport T3CODE_HOME="$MOORAGE_HOME"\nT3_NODE_SCRIPT_PATH=@@T3_NODE_SCRIPT_PATH@@`,
  ],
  [
    `T3_ARCHIVE_VERSION=@@T3_ARCHIVE_VERSION@@`,
    `T3_ARCHIVE_VERSION=@@T3_ARCHIVE_VERSION@@\n${FIND_VERSION}`,
  ],
  // A `t3` on PATH is T3 Code's, even with our version number.
  [`T3_SYSTEM_EXECUTABLE="$(command -v t3 2>/dev/null || true)"`, `T3_SYSTEM_EXECUTABLE=`],
  // Stopping and reading the log look for the same folder as starting, which a login profile can move.
  [`remoteCommandArgs: ["sh", "-s"],`, `remoteCommandArgs: remoteLoginShellArgs(),`, 2],
  // As service.env does for the background service.
  [`nohup env T3CODE_NO_BROWSER=1`, `nohup env DO_NOT_TRACK=1 T3CODE_NO_BROWSER=1`],
  [
    `    "Darwin arm64") T3_PLATFORM_KEY="darwin-arm64" ;;
    "Linux arm64" | "Linux aarch64") T3_PLATFORM_KEY="linux-arm64" ;;
`,
    "",
  ],
  [
    String.raw`printf 'Remote host %s has no t3 release archive.\\n'`,
    String.raw`printf '${PRODUCT_NAME} has no release for this computer (%s), only for Linux x64. Start ${PRODUCT_NAME} on it yourself and add it with a pairing link.\\n'`,
  ],
  [
    String.raw`printf 'Could not download t3 %s from %s. If this host cannot reach it, install t3 %s on it with https://t3.codes/install.sh (T3CODE_VERSION=%s; T3CODE_RELEASE_BASE_URL selects a mirror).\\n' "$T3_ARCHIVE_VERSION" "$T3_RELEASE_BASE_URL_SHOWN" "$T3_ARCHIVE_VERSION" "$T3_ARCHIVE_VERSION" >&2`,
    String.raw`printf 'Could not download ${PRODUCT_NAME} %s from %s. Check that this computer can open that address, then try again.\\n' "$T3_ARCHIVE_VERSION" "$T3_RELEASE_BASE_URL_SHOWN" >&2`,
  ],
];

/** Whether the file, once the names above are in it, still uses T3 Code's folder somewhere. */
export const usesT3HomeOverSsh = (code: string) => /\$(?:HOME|\\?\{HOME\})\/\.t3\b/.test(code);
