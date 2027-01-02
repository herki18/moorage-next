// oxlint-disable effecttsgo/node-builtin-import -- Makes real files, as the launcher does.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import { serviceUnitProgramOf } from "../cloud/serviceProtocol.ts";
import {
  ownWindowsProgram,
  releasedWindowsProgram,
  withOwnProgram,
  withReleasedProgram,
} from "./windowsProgram.ts";

let directory: string;
beforeEach(() => {
  directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "windows-program-"));
});
afterEach(() => NodeFS.rmSync(directory, { recursive: true, force: true }));

const task = (program: string) =>
  `<Arguments>--headless "${program}" "__service-launcher" "--base-dir" "C:\\home"</Arguments>`;

it("runs a release's t3.exe as moorage-next.exe, without a second copy on the disk", () => {
  const released = NodePath.join(directory, "t3.exe");
  const own = NodePath.join(directory, "moorage-next.exe");
  NodeFS.writeFileSync(released, "program");

  expect(ownWindowsProgram(released)).toBe(own);
  expect(ownWindowsProgram(released)).toBe(own);
  expect(NodeFS.statSync(own).ino).toBe(NodeFS.statSync(released).ino);
  expect(releasedWindowsProgram(own)).toBe(released);

  expect(withOwnProgram(task(released), serviceUnitProgramOf)).toBe(task(own));
  expect(withReleasedProgram(task(own))).toBe(task(released));
});

it("stays with t3.exe where the second name cannot be made, and leaves other programs alone", () => {
  const released = NodePath.join(directory, "missing", "t3.exe");
  const own = NodePath.join(directory, "missing", "moorage-next.exe");
  expect(ownWindowsProgram(released)).toBe(released);
  expect(withOwnProgram(task(own), serviceUnitProgramOf)).toBe(task(released));

  const linux = NodePath.join(directory, "t3");
  expect(ownWindowsProgram(linux)).toBe(linux);
  const unit = `ExecStart=${linux} __service-launcher\n`;
  expect(withOwnProgram(unit, serviceUnitProgramOf)).toBe(unit);
});
