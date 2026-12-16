import { describe, expect, it } from "vite-plus/test";

import { codeFolderDestination, codeFolderOf } from "./moorageCodeFolder.ts";

describe("codeFolderOf", () => {
  it("uses ~/code with host folders when nothing is set, never the bare home folder", () => {
    const folder = codeFolderOf({ addProjectBaseDirectory: "", ghqCloneLayout: false });
    expect(folder).toEqual({ folder: "~/code/", hostFolders: true, isDefault: true });
    expect(codeFolderDestination(folder, "github.com/herki18/moorage-next")).toBe(
      "~/code/github.com/herki18/moorage-next",
    );
  });

  it("keeps a set folder and its layout, on Windows too", () => {
    expect(
      codeFolderDestination(
        codeFolderOf({ addProjectBaseDirectory: "D:\\code", ghqCloneLayout: true }),
        "https://github.com/herki18/moorage-next.git",
      ),
    ).toBe("D:\\code\\github.com\\herki18\\moorage-next");
    expect(
      codeFolderDestination(
        codeFolderOf({ addProjectBaseDirectory: "/mnt/devdisk/code", ghqCloneLayout: false }),
        "git@github.com:herki18/moorage-next.git",
      ),
    ).toBe("/mnt/devdisk/code/moorage-next");
  });
});
