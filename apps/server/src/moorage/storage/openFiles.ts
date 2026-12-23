// oxlint-disable effecttsgo/node-builtin-import -- reads many small files of `/proc`, where most may be gone by then.
import * as NodeFSP from "node:fs/promises";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import * as ProcessRunner from "../../processRunner.ts";

const inside = (folder: string, target: string) =>
  target === folder || target.startsWith(`${folder}/`);

const ignoreGone = <A>(read: Promise<A>, otherwise: A) => read.catch(() => otherwise);

/** Programs of this server that only measure. They hold nothing up, and go on while others ask. */
export const ownReaders = new Set<string>();

async function readProcess(pid: string, folders: ReadonlyArray<string>, looksAtVariables: boolean) {
  const root = `/proc/${pid}`;
  const link = (name: string) => ignoreGone(NodeFSP.readlink(`${root}/${name}`), "");
  const descriptors = await ignoreGone(NodeFSP.readdir(`${root}/fd`), []);
  const targets = [
    await link("cwd"),
    await link("exe"),
    await link("root"),
    ...(await Promise.all(descriptors.map((descriptor) => link(`fd/${descriptor}`)))),
  ];
  const loaded = await ignoreGone(NodeFSP.readFile(`${root}/maps`, "utf8"), "");
  for (const line of loaded.split("\n")) {
    const start = line.indexOf("/");
    // As the system writes a line break there.
    if (start > 0) targets.push(line.slice(start).replaceAll("\\012", "\n"));
  }
  // Such as `TMPDIR`: the next file it makes goes there, even if none is open now.
  const variables = looksAtVariables
    ? await ignoreGone(NodeFSP.readFile(`${root}/environ`, "utf8"), "")
    : "";
  const used = folders.filter(
    (folder) => variables.includes(folder) || targets.some((target) => inside(folder, target)),
  );
  if (used.length === 0) return null;
  return { used, name: (await ignoreGone(NodeFSP.readFile(`${root}/comm`, "utf8"), "")).trim() };
}

/**
 * The programs that have something in these folders open, work in them or run from them. Those of
 * other people of the computer can't be seen. Null where this could not be found out, except on
 * Windows, which refuses by itself to move what is open.
 */
export const programsUsing = Effect.fn("storage.programsUsing")(function* (
  folders: ReadonlyArray<string>,
  { looksAtVariables }: { readonly looksAtVariables: boolean },
) {
  const platform = yield* HostProcess.Platform;
  const programs = new Map<string, Set<string>>(folders.map((folder) => [folder, new Set()]));
  const add = (folder: string, name: string) => programs.get(folder)?.add(name || "?");
  if (platform === "win32" || folders.length === 0) return programs;
  const own = new Set([String(process.pid), ...ownReaders]);
  if (platform === "linux") {
    const pids = yield* Effect.promise(() => ignoreGone(NodeFSP.readdir("/proc"), []));
    const numbered = pids.filter((name) => /^\d+$/.test(name) && !own.has(name));
    if (numbered.length === 0) return null;
    yield* Effect.forEach(
      numbered,
      (pid) =>
        Effect.promise(() => readProcess(pid, folders, looksAtVariables)).pipe(
          Effect.map((found) => found?.used.forEach((folder) => add(folder, found.name))),
        ),
      { concurrency: 16, discard: true },
    );
    return programs;
  }
  const runner = yield* ProcessRunner.ProcessRunner;
  const listed = yield* runner
    .run({ command: "lsof", args: ["-w", "-n", "-P", "-F", "pcn"], timeout: "30 seconds" })
    .pipe(Effect.option);
  // Ends with 1 when it could not read something, which is usual.
  if (listed._tag === "None" || listed.value.stdout === "") return null;
  let pid = "";
  let name = "";
  for (const line of listed.value.stdout.split("\n")) {
    if (line.startsWith("p")) pid = line.slice(1);
    else if (line.startsWith("c")) name = line.slice(1);
    else if (line.startsWith("n") && !own.has(pid))
      for (const folder of folders) if (inside(folder, line.slice(1))) add(folder, name);
  }
  return programs;
});
