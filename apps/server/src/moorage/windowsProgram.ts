// oxlint-disable effecttsgo/node-builtin-import -- The service launcher has no Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { DESKTOP_COMMAND_NAME } from "@t3tools/shared/productName";

/** What Windows shows the server and its launcher as, instead of `t3.exe`. */
const WINDOWS_PROGRAM = `${DESKTOP_COMMAND_NAME}.exe`;

const isReleasedName = (program: string) => /(?:^|[\\/])t3\.exe$/i.test(program);

/**
 * The program of a version on Windows under our own name. A release keeps `t3.exe`, since installed
 * versions look for that file in an update; this is a second name of the same file, so it takes no
 * space. Where a disk can't do that it stays `t3.exe`. Any other program is returned as it is.
 */
export function ownWindowsProgram(program: string): string {
  if (!isReleasedName(program)) return program;
  const own = NodePath.join(NodePath.dirname(program), WINDOWS_PROGRAM);
  try {
    if (!NodeFS.existsSync(own)) NodeFS.linkSync(program, own);
    return own;
  } catch {
    // Another process may have made it just now.
    return NodeFS.existsSync(own) ? own : program;
  }
}

/** The other way round: the file T3 Code's code knows the program by. */
export const releasedWindowsProgram = (program: string) =>
  program.replace(/(^|[\\/])moorage-next\.exe$/i, "$1t3.exe");

const TASK_PROGRAM =
  /(<Arguments>--headless "[^"<]*?[\\/])(?:t3|moorage-next)(\.exe" "__service-launcher")/;

/** A scheduled task as T3 Code's code would write it, to compare two without the name. */
export const withReleasedProgram = (task: string) => task.replace(TASK_PROGRAM, "$1t3$2");

/** A scheduled task that starts its version under our name. `programOf` reads the program from it. */
export function withOwnProgram(
  task: string,
  programOf: (task: string) => string | undefined,
): string {
  const released = withReleasedProgram(task);
  const program = programOf(released);
  return program === undefined || ownWindowsProgram(program) === program
    ? released
    : released.replace(TASK_PROGRAM, `$1${DESKTOP_COMMAND_NAME}$2`);
}
