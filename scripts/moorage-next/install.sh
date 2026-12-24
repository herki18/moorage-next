#!/usr/bin/env bash
# Sets up the Moorage Next server and its Linux build service from the newest release, as
# independent background services (MOORAGE.md, Releases). Run it again to repair the setup, or pass
# --uninstall-builds to remove the build service, shims, and PATH entries. A setup made by the
# earlier install.sh, which built from source, is moved over: its data and settings stay, a backup
# is made first, and the old setup comes back if the new one does not start.
set -euo pipefail

mode="install"
case "${1-}" in
  "") ;;
  --uninstall-builds)
    mode="uninstall-builds"
    shift
    ;;
  *)
    echo "install.sh: usage: install.sh [--uninstall-builds]" >&2
    exit 1
    ;;
esac
if [[ "$#" -gt 0 ]]; then
  echo "install.sh: usage: install.sh [--uninstall-builds]" >&2
  exit 1
fi

repository="herki18/moorage-next"
root="${MOORAGE_NEXT_ROOT:-$HOME/.local/share/moorage-next}"
port="${MOORAGE_NEXT_PORT:-3790}"
home="$root/home"
unit="moorage-next.service"
builds_unit="moorage-next-builds.service"
unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
unit_path="$unit_dir/$unit"
builds_unit_path="$unit_dir/$builds_unit"
builds_dropin_dir="$unit_dir/$unit.d"
builds_dropin_path="$builds_dropin_dir/20-moorage-builds.conf"
builds_runtime="$home/runtime/builds"
builds_bin="$builds_runtime/bin"
builds_log="$home/userdata/logs/build-service.log"
backup="$root/backup-$(date +%Y%m%d-%H%M%S)"

cleanup_dirs=()
cleanup() {
  if [[ "${#cleanup_dirs[@]}" -gt 0 ]]; then
    rm -rf "${cleanup_dirs[@]}"
  fi
}
trap cleanup EXIT

fail() {
  echo "install.sh: $1" >&2
  exit 1
}

# Rewrites or removes the marked PATH block in shell startup files without duplicating it.
# Moves the block to the end on install/repair so it runs after environment.d and toolchain hooks (e.g. ~/.cargo/env).
edit_shell_profiles() {
  local action="$1"
  local bin_dir="$2"
  shift 2
  python3 - "$action" "$bin_dir" "$@" <<'PY'
from __future__ import annotations

import os
import stat
import sys
import tempfile

action = sys.argv[1]
bin_dir = sys.argv[2]
files = sys.argv[3:]

BEGIN = "# >>> moorage-next-builds >>>"
END = "# <<< moorage-next-builds <<<"
MAX_BLOCK_BODY_LINES = 16


def sh_single_quote(value: str) -> str:
    return "'" + value.replace("'", "'\\''") + "'"


quoted = sh_single_quote(bin_dir)
block_lines = [
    f"{BEGIN}\n",
    f"if [ -d {quoted} ]; then\n",
    '  case "${PATH-}" in\n',
    f"    {quoted}|{quoted}:*) ;;\n",
    f'    *) export PATH={quoted}"${{PATH:+:$PATH}}" ;;\n',
    "  esac\n",
    "fi\n",
    f"{END}\n",
]


def split_lines_keepends(text: str) -> list[str]:
    if not text:
        return []
    parts = text.split("\n")
    lines = [part + "\n" for part in parts[:-1]]
    if parts[-1]:
        lines.append(parts[-1])
    return lines


def line_body(line: str) -> str:
    return line.rstrip("\r\n")


def atomic_write(path: str, content: str, mode: int | None) -> None:
    target = os.path.realpath(path)
    parent = os.path.dirname(target) or "."
    os.makedirs(parent, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".moorage-builds-", dir=parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", errors="surrogateescape", newline="") as handle:
            handle.write(content)
        if mode is not None:
            os.chmod(tmp_path, stat.S_IMODE(mode))
        os.replace(tmp_path, target)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def find_block_spans(lines: list[str]) -> list[tuple[int, int]] | None:
    spans: list[tuple[int, int]] = []
    i = 0
    n = len(lines)
    while i < n:
        body = line_body(lines[i])
        if body == END:
            return None
        if body == BEGIN:
            end_idx: int | None = None
            limit = min(n, i + MAX_BLOCK_BODY_LINES + 2)
            for j in range(i + 1, limit):
                j_body = line_body(lines[j])
                if j_body == BEGIN:
                    return None
                if j_body == END:
                    end_idx = j
                    break
            if end_idx is None:
                return None
            spans.append((i, end_idx))
            i = end_idx + 1
            continue
        i += 1
    return spans


def process_lines(lines: list[str], append_block: bool) -> list[str] | None:
    spans = find_block_spans(lines)
    if spans is None:
        return None
    if not spans and not append_block:
        return lines

    out: list[str] = []
    n = len(lines)
    span_idx = 0
    i = 0
    while i < n:
        if span_idx < len(spans) and i == spans[span_idx][0]:
            end_idx = spans[span_idx][1]
            span_idx += 1
            # Drop a single blank separator line left adjacent to the removed block.
            if out and line_body(out[-1]) == "":
                out.pop()
            elif not out and end_idx + 1 < n and line_body(lines[end_idx + 1]) == "":
                i = end_idx + 2
                continue
            i = end_idx + 1
            continue
        out.append(lines[i])
        i += 1

    if append_block:
        while out and line_body(out[-1]) == "":
            out.pop()
        if out:
            if not out[-1].endswith("\n"):
                out[-1] = out[-1] + "\n"
            out.append("\n")
        out.extend(block_lines)
    else:
        while out and line_body(out[-1]) == "":
            out.pop()

    return out


for path in files:
    existed = os.path.exists(path)
    if action == "remove" and not existed:
        continue
    if os.path.islink(path) and not existed:
        sys.stderr.write(f"install.sh: warning: {path} is a link to a missing file; leaving it unchanged.\n")
        continue
    real_target = os.path.realpath(path)
    mode = os.stat(real_target).st_mode if existed else 0o644
    original = ""
    if existed:
        with open(real_target, "r", encoding="utf-8", errors="surrogateescape", newline="") as handle:
            original = handle.read()
    lines = split_lines_keepends(original)
    updated_lines = process_lines(lines, action == "upsert")
    if updated_lines is None:
        sys.stderr.write(
            f"install.sh: warning: {path} has unmatched moorage-next-builds markers; leaving it unchanged.\n"
        )
        continue
    updated = "".join(updated_lines)
    if updated != original or (action == "upsert" and not existed):
        atomic_write(path, updated, mode)
PY
}

install_file_if_changed() {
  local src="$1"
  local dest="$2"
  local mode="$3"
  local staging_dir="$4"
  if [[ -f "$dest" ]] && [[ "$(sha256sum <"$src")" == "$(sha256sum <"$dest")" ]]; then
    chmod "$mode" "$dest"
    return 1
  fi
  local staged="$staging_dir/$(basename "$dest")"
  cp "$src" "$staged"
  chmod "$mode" "$staged"
  mv -f "$staged" "$dest"
  return 0
}

write_file_if_changed() {
  local target="$1"
  local mode="${2:-0644}"
  mkdir -p "$(dirname "$target")"
  local tmp
  tmp="$(mktemp "$(dirname "$target")/.moorage-builds-XXXXXX")"
  cat >"$tmp"
  chmod "$mode" "$tmp"
  if [[ -f "$target" ]] && [[ "$(sha256sum <"$tmp")" == "$(sha256sum <"$target")" ]]; then
    rm -f "$tmp"
    return 1
  fi
  mv -f "$tmp" "$target"
  return 0
}

render_builds_unit() {
  python3 - "$builds_runtime/t3" "$builds_log" <<'PY'
import re
import sys

t3_path, log_path = sys.argv[1], sys.argv[2]
if re.search(r'[\x00-\x1f\x7f"\'\\]', t3_path):
    sys.stderr.write(f"install.sh: systemd cannot run build-service from {t3_path!r}\n")
    sys.exit(1)


def escape_specifiers(value: str) -> str:
    return value.replace("%", "%%")


def quote_systemd(value: str) -> str:
    escaped = escape_specifiers(value)
    if re.search(r'[\s"\'\\]', escaped):
        return '"' + escaped.replace("\\", "\\\\").replace('"', '\\"') + '"'
    return escaped


unit = "\n".join(
    [
        "[Unit]",
        "Description=Moorage Next build service",
        "StartLimitIntervalSec=300",
        "StartLimitBurst=5",
        "",
        "[Service]",
        "Type=simple",
        "WorkingDirectory=%h",
        f"ExecStart={quote_systemd(t3_path)} build-service",
        "KillMode=mixed",
        "OOMPolicy=continue",
        "Restart=always",
        "RestartSec=5",
        "OOMScoreAdjust=100",
        f"StandardOutput=append:{escape_specifiers(log_path)}",
        f"StandardError=append:{escape_specifiers(log_path)}",
        "",
        "[Install]",
        "WantedBy=default.target",
        "",
    ]
)
sys.stdout.write(unit)
PY
}

ensure_linger() {
  if ! command -v loginctl >/dev/null 2>&1; then
    echo "install.sh: loginctl is missing; cannot check whether user services start at boot." >&2
    return 0
  fi
  local uid linger
  uid="$(id -u)"
  linger="$(loginctl show-user "$uid" --property=Linger --value 2>/dev/null || true)"
  if [[ "$linger" == "yes" ]]; then
    echo "User lingering is enabled (this also starts your other enabled user services at boot)."
    return 0
  fi
  if loginctl enable-linger --no-ask-password "$uid" 2>/dev/null; then
    echo "Enabled user lingering (this also starts your other enabled user services at boot)."
    return 0
  fi
  echo "install.sh: lingering is disabled; $builds_unit will not start at boot until you run: sudo loginctl enable-linger \"\$(id -un)\"" >&2
}

uninstall_builds() {
  for tool in python3; do
    command -v "$tool" >/dev/null || fail "$tool is missing."
  done
  if command -v systemctl >/dev/null 2>&1; then
    systemctl --user disable --now "$builds_unit" 2>/dev/null || true
  fi
  rm -f "$builds_unit_path"
  rm -f "$builds_dropin_path"
  rmdir "$builds_dropin_dir" 2>/dev/null || true
  if command -v systemctl >/dev/null 2>&1; then
    systemctl --user daemon-reload 2>/dev/null || true
    systemctl --user reset-failed "$builds_unit" 2>/dev/null || true
  fi
  edit_shell_profiles remove "$builds_bin" \
    "$HOME/.profile" \
    "$HOME/.bash_profile" \
    "$HOME/.bash_login" \
    "$HOME/.bashrc" \
    "$HOME/.zprofile" \
    "$HOME/.zshrc"
  rm -rf "$builds_runtime"
  echo "Removed Moorage Next build service ($builds_unit), shims, and PATH entries."
  echo "Build history remains in ${MOORAGE_BUILD_ROOT:-$HOME/.local/state/moorage-builds}."
  echo "Restart $unit (systemctl --user restart $unit) and open a new shell to drop the removed PATH entry."
}

if [[ "$mode" == "uninstall-builds" ]]; then
  uninstall_builds
  exit 0
fi

for tool in curl python3 tar sha256sum systemctl; do
  command -v "$tool" >/dev/null || fail "$tool is missing."
done
[[ "$(uname -sm)" == "Linux x86_64" ]] || fail "releases are only built for Linux x64."
answers() {
  curl --silent --fail --output /dev/null --retry 45 --retry-delay 2 --retry-connrefused \
    --max-time 5 "http://127.0.0.1:$port/"
}

version="$(curl -fsSL --retry 3 "https://api.github.com/repos/$repository/releases?per_page=100" | python3 -c '
import json, re, sys
# GitHub does not list releases in version order (.9 above .24), so compare the numbers.
versions = []
for release in json.load(sys.stdin):
    match = re.fullmatch(r"v(\d+)\.(\d+)\.(\d+)-nightly\.(\d{8})\.(\d+)", release["tag_name"])
    if match and not release["draft"]:
        versions.append((tuple(map(int, match.groups())), release["tag_name"][1:]))
if versions:
    print(max(versions)[1])
')"
[[ -n "$version" ]] || fail "found no release of $repository."

# The layout the service launcher and its updates use: <home>/runtime/versions/<version>/t3.
versions="$home/runtime/versions"
runtime="$versions/$version"
if [[ "$(cat "$runtime/.install-complete" 2>/dev/null)" != "$version" ]]; then
  echo "Downloading Moorage Next $version..."
  mkdir -p "$versions"
  staging="$(mktemp -d "$versions/.staging-XXXXXX")"
  cleanup_dirs+=("$staging")
  archive="t3-$version-linux-x64.tar.gz"
  release="https://github.com/$repository/releases/download/v$version"
  curl -fsSL --retry 3 -o "$staging/SHA256SUMS" "$release/SHA256SUMS"
  curl -fL --retry 3 --progress-bar -o "$staging/$archive" "$release/$archive"
  (cd "$staging" && grep " $archive\$" SHA256SUMS | sha256sum --check --quiet -)
  mkdir "$staging/t3"
  tar -xzf "$staging/$archive" -C "$staging/t3" --strip-components=1
  "$staging/t3/t3" --version >/dev/null
  printf '%s' "$version" >"$staging/t3/.install-complete"
  rm -rf "$runtime"
  mv "$staging/t3" "$runtime"
fi

# The launcher reads these on every start, also after an update.
if [[ ! -e "$home/service.env" ]]; then
  (
    umask 077
    printf 'T3CODE_HOST=127.0.0.1\nT3CODE_PORT=%s\nDO_NOT_TRACK=1\n' "$port" >"$home/service.env"
  )
fi

moving=""
if [[ -e "$unit_path" ]] && ! grep -q __service-launcher "$unit_path"; then
  moving=1
  echo "Moving the existing setup; its backup is $backup."
  systemctl --user stop "$unit"
  mkdir -m 700 "$backup"
  cp -a "$home/userdata" "$unit_path" "$backup/"
fi
restore() {
  [[ -n "$moving" ]] || fail "$1"
  echo "install.sh: $1 Putting the old setup back." >&2
  systemctl --user stop "$unit" || true
  mv "$home/userdata" "$backup/userdata-failed"
  cp -a "$backup/userdata" "$home/userdata"
  cp -a "$backup/$unit" "$unit_path"
  systemctl --user daemon-reload
  systemctl --user restart "$unit"
  answers || fail "the old setup does not answer either; see $backup."
  exit 1
}

# Ready before `service install` restarts the server, which adds builds/bin to its PATH only if it exists
# at startup. The old PATH drop-in from an earlier install goes too.
if [[ -f "$runtime/build-shim/t3-build-shim" ]]; then
  mkdir -p "$builds_bin"
fi
if [[ -e "$builds_dropin_path" || -L "$builds_dropin_path" ]]; then
  rm -f "$builds_dropin_path"
  rmdir "$builds_dropin_dir" 2>/dev/null || true
fi

# Only this server's own variables: a T3CODE_* or service variable from the shell would end up in it.
env -i HOME="$HOME" USER="${USER:-}" PATH="$PATH" LANG="${LANG:-C.UTF-8}" \
  XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}" \
  ${DBUS_SESSION_BUS_ADDRESS:+DBUS_SESSION_BUS_ADDRESS="$DBUS_SESSION_BUS_ADDRESS"} \
  ${XDG_CONFIG_HOME:+XDG_CONFIG_HOME="$XDG_CONFIG_HOME"} \
  DO_NOT_TRACK=1 "$runtime/t3" service install --base-dir "$home" ||
  restore "the service could not be set up."

# Set up the independent Linux build service and stand-in shims outside runtime/versions so
# server restarts, updates, and version pruning never interrupt running builds.
install_builds() {
  local source_shim="$runtime/build-shim/t3-build-shim"

  mkdir -p "$builds_runtime/lib" "$builds_bin" "$(dirname "$builds_log")"

  local stale
  for stale in "$builds_runtime"/.staging-*; do
    if [[ -e "$stale" || -L "$stale" ]]; then
      rm -rf "$stale"
    fi
  done

  # Not local: the exit trap runs after this function has returned.
  builds_staging=""
  cleanup_builds_staging() {
    if [[ -n "$builds_staging" ]]; then
      rm -rf "$builds_staging"
    fi
  }
  trap cleanup_builds_staging EXIT
  builds_staging="$(mktemp -d "$builds_runtime/.staging-XXXXXX")"

  # Atomic renames preserve open inodes for any already-running build service or shim; unchanged files keep their inode.
  if [[ -f "$runtime/lib/libatomic.so.1" ]]; then
    install_file_if_changed "$runtime/lib/libatomic.so.1" "$builds_runtime/lib/libatomic.so.1" 0644 "$builds_staging" || true
  fi
  if [[ -f "$runtime/lib/libatomic.so.1.LICENSE" ]]; then
    install_file_if_changed "$runtime/lib/libatomic.so.1.LICENSE" "$builds_runtime/lib/libatomic.so.1.LICENSE" 0644 "$builds_staging" || true
  fi
  install_file_if_changed "$runtime/t3" "$builds_runtime/t3" 0755 "$builds_staging" || true
  install_file_if_changed "$source_shim" "$builds_runtime/t3-build-shim" 0755 "$builds_staging" || true
  printf '%s\n' "$version" | write_file_if_changed "$builds_runtime/.install-complete" 0644 || true

  # Always rewrite shims and owner CLI so re-running repairs broken or missing entries.
  ln -sfn "../t3-build-shim" "$builds_bin/cargo"
  ln -sfn "../t3-build-shim" "$builds_bin/dotnet"
  ln -sfn "../t3-build-shim" "$builds_bin/t3-build-service"
  # The rest needs to look at this computer: which .NET it has and which programs people added.
  # The server tries again at its next start when this fails.
  : >"$builds_runtime/.links-pending"
  if "$builds_bin/t3-build-service" link; then
    rm -f "$builds_runtime/.links-pending"
  else
    echo "install.sh: warning: some stand-ins could not be created; the server retries when it starts." >&2
  fi

  local profile_files=("$HOME/.profile" "$HOME/.bashrc")
  if [[ -e "$HOME/.bash_profile" || -L "$HOME/.bash_profile" ]]; then
    profile_files+=("$HOME/.bash_profile")
  elif [[ -e "$HOME/.bash_login" || -L "$HOME/.bash_login" ]]; then
    profile_files+=("$HOME/.bash_login")
  fi
  local login_shell="${SHELL:-}"
  if [[ "${login_shell##*/}" == "zsh" ]]; then
    profile_files+=("$HOME/.zprofile" "$HOME/.zshrc")
  else
    if [[ -e "$HOME/.zprofile" || -L "$HOME/.zprofile" ]]; then
      profile_files+=("$HOME/.zprofile")
    fi
    if [[ -e "$HOME/.zshrc" || -L "$HOME/.zshrc" ]]; then
      profile_files+=("$HOME/.zshrc")
    fi
  fi
  edit_shell_profiles upsert "$builds_bin" "${profile_files[@]}"

  local builds_unit_changed="" builds_unit_text
  # Rendered first: a failed render must not write an empty unit.
  builds_unit_text="$(render_builds_unit)"
  if printf '%s\n' "$builds_unit_text" | write_file_if_changed "$builds_unit_path" 0644; then
    builds_unit_changed=1
  fi

  ensure_linger
  systemctl --user daemon-reload
  systemctl --user enable "$builds_unit"

  if ! systemctl --user is-active --quiet "$builds_unit"; then
    systemctl --user reset-failed "$builds_unit" 2>/dev/null || true
    systemctl --user start "$builds_unit"
  elif [[ -n "$builds_unit_changed" ]]; then
    local status_out
    status_out="$("$builds_runtime/t3" build-service queue status 2>/dev/null || true)"
    if printf '%s\n' "$status_out" | grep -qx 'running: 0' &&
      printf '%s\n' "$status_out" | grep -qx 'waiting: 0'; then
      systemctl --user try-restart "$builds_unit"
    else
      echo "Moorage Next build service ($builds_unit) unit updated; left running while builds are active."
    fi
  fi
}

answers || restore "the server did not answer on port $port."

# The server puts `turn` there when it starts. This is for the owner's own terminals.
turn_link="$HOME/.local/bin/turn"
if [[ -x "$home/runtime/turn/bin/turn" ]]; then
  if [[ -e "$turn_link" && ! -L "$turn_link" ]]; then
    echo "install.sh: warning: $turn_link is another program and was left alone. Commands started with it don't take turns with those of Moorage Next." >&2
  else
    mkdir -p "$HOME/.local/bin"
    ln -sfn "$home/runtime/turn/bin/turn" "$turn_link"
  fi
fi

echo "Moorage Next $version is running on http://127.0.0.1:$port ($unit) and updates itself."

if [[ -f "$runtime/build-shim/t3-build-shim" ]]; then
  builds_rc=0
  set +e
  (
    set -euo pipefail
    install_builds
  )
  builds_rc=$?
  set -e
  if [[ "$builds_rc" -eq 0 ]]; then
    echo "Build service ($builds_unit) is enabled with shims in $builds_bin."
  else
    echo "install.sh: warning: build service setup failed; Moorage Next server was left running. Re-run install.sh to retry." >&2
  fi
else
  echo "Release $version does not include the build service; skipping build service setup."
fi
