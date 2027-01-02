// What Windows shows of a program: its name, company, version and icon in Task Manager, firewall
// questions and the file's properties. The server is built from Node's own node.exe, which says
// Node.js there, and a Rust program says nothing: windows-details.ts <version> <name> <program.exe>.
// oxlint-disable effecttsgo/node-builtin-import -- A build step that runs outside the Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { DESKTOP_COMMAND_NAME, PRODUCT_NAME } from "@t3tools/shared/productName";
import * as ResEdit from "resedit";

const ICON = NodeURL.fileURLToPath(
  new URL("../../assets/prod/t3-black-windows.ico", import.meta.url),
);
const ENGLISH = { lang: 1033, codepage: 1200 };

/** Windows has room for four numbers: 0.1.19-nightly.20270101.150 becomes 0.1.19.150. */
const fourNumbers = (version: string) => {
  const [release = "", ...rest] = version.split("-");
  return `${release}.${/\.(\d+)$/.exec(rest.join("-"))?.[1] ?? "0"}`;
};

/** Returns the program with Moorage Next's details. Everything else in it stays, also Node's copyright. */
export function withWindowsDetails(
  program: Uint8Array,
  details: { readonly version: string; readonly name: string; readonly fileName: string },
): Uint8Array {
  // The changed file no longer fits Node's signature, which the library leaves out.
  const exe = ResEdit.NtExecutable.from(program, { ignoreCert: true });
  const resources = ResEdit.NtExecutableResource.from(exe);

  const info =
    ResEdit.Resource.VersionInfo.fromEntries(resources.entries)[0] ??
    ResEdit.Resource.VersionInfo.createEmpty();
  const numbers = fourNumbers(details.version);
  info.setFileVersion(numbers, ENGLISH.lang);
  info.setProductVersion(numbers, ENGLISH.lang);
  info.setStringValues(ENGLISH, {
    CompanyName: PRODUCT_NAME,
    ProductName: PRODUCT_NAME,
    FileDescription: details.name,
    FileVersion: numbers,
    ProductVersion: details.version,
    InternalName: details.name,
    OriginalFilename: details.fileName,
  });
  info.outputToResourceEntries(resources.entries);

  const icon = ResEdit.Data.IconFile.from(NodeFS.readFileSync(ICON));
  const group = ResEdit.Resource.IconGroupEntry.fromEntries(resources.entries)[0];
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
    resources.entries,
    group?.id ?? 1,
    group?.lang ?? ENGLISH.lang,
    icon.icons.map((item) => item.data),
  );

  resources.outputResource(exe);
  return new Uint8Array(exe.generate());
}

if (import.meta.main) {
  const [version, name, file] = process.argv.slice(2);
  if (version === undefined || name === undefined || file === undefined) {
    throw new Error("windows-details.ts: usage: windows-details.ts <version> <name> <program.exe>");
  }
  // The name the server runs under, apps/server/src/moorage/windowsProgram.ts.
  const fileName = NodePath.basename(file).replace("t3-win-x64", DESKTOP_COMMAND_NAME);
  NodeFS.writeFileSync(
    file,
    withWindowsDetails(NodeFS.readFileSync(file), { version, name, fileName }),
  );
}
