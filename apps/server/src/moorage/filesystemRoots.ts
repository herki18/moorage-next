import type { FilesystemRoot, FilesystemRootsResult } from "@t3tools/contracts/filesystem";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import type * as HostResources from "../resourceTelemetry/HostResources.ts";

/** Where a folder browser on this computer starts: its home folder, then its disks. */
export const readFilesystemRoots = Effect.fn("Moorage.readFilesystemRoots")(function* (
  hostResources: HostResources.HostResources["Service"],
): Effect.fn.Return<FilesystemRootsResult> {
  const platform = yield* HostProcess.Platform;
  const homePath = yield* HostProcess.HomeDirectory;
  const mounts = yield* hostResources.mounts;
  const kind = platform === "win32" ? "drive" : "mount";
  // A computer that lists no disk still has the one its home folder is on.
  const fallback =
    platform === "win32"
      ? /^([A-Za-z]):/.exec(homePath.trim())?.[1]?.toUpperCase().concat(":\\")
      : "/";
  const discovered = mounts.length > 0 || fallback === undefined ? mounts : [{ mount: fallback }];

  const roots: Array<FilesystemRoot> = [];
  const seen = new Set<string>();
  if (homePath.trim().length > 0) {
    roots.push({ kind: "home", path: homePath });
    seen.add(homePath);
  }
  for (const entry of discovered.toSorted((left, right) => left.mount.localeCompare(right.mount))) {
    if (seen.has(entry.mount)) continue;
    seen.add(entry.mount);
    roots.push({
      kind,
      path: entry.mount,
      ...("label" in entry && entry.label ? { label: entry.label } : {}),
    });
  }
  return { homePath, roots };
});
