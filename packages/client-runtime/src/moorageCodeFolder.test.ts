import { describe, expect, it } from "vite-plus/test";

import {
  codeFolderDestination,
  codeFolderOf,
  codeFolderPatchForHostFolders,
  codeFolderPatchForPath,
} from "./moorageCodeFolder.ts";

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

  it("preserves host folders when moving from default to a custom path", () => {
    const def = codeFolderOf({ addProjectBaseDirectory: "", ghqCloneLayout: false });
    expect(codeFolderPatchForPath(def, "D:\\code")).toEqual({
      addProjectBaseDirectory: "D:\\code",
      ghqCloneLayout: true,
    });
    expect(codeFolderPatchForPath(def, "  ")).toEqual({
      addProjectBaseDirectory: "",
      ghqCloneLayout: false,
    });
    const custom = codeFolderOf({
      addProjectBaseDirectory: "/mnt/devdisk/code",
      ghqCloneLayout: false,
    });
    expect(codeFolderPatchForPath(custom, "/srv/code")).toEqual({
      addProjectBaseDirectory: "/srv/code",
    });
    expect(codeFolderPatchForHostFolders(def, false)).toEqual({
      addProjectBaseDirectory: "~/code",
      ghqCloneLayout: false,
    });
    expect(codeFolderPatchForHostFolders(custom, true)).toEqual({ ghqCloneLayout: true });
    // The computer's one folder for agents gives the default, and the switch must not move it.
    const inOneFolder = codeFolderOf({
      addProjectBaseDirectory: "",
      ghqCloneLayout: false,
      agentFolder: "/mnt/disk",
    });
    expect(codeFolderPatchForHostFolders(inOneFolder, false)).toEqual({
      addProjectBaseDirectory: "/mnt/disk/projects",
      ghqCloneLayout: false,
    });
  });
});
