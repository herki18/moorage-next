import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { repositoryGroupingKeyOf } from "@t3tools/contracts/environment";
import type { StorageEntry } from "@t3tools/contracts/moorageStorage";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { clonesSetting } from "@t3tools/shared/agentFolder";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isNetworkPath, isWslSharePath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import { scratchFolderRoot } from "../../project/ManagedProjectFolders.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import {
  isFilesystemRoot,
  managedWorktreesDirectories,
  resolveWorktreesDirectory,
} from "../../worktreesDirectory.ts";
import * as AgentFolder from "./AgentFolder.ts";
import { RUST_FOLDER_VARIABLES } from "./agentVariables.ts";
import { isAside, readRemovals } from "./removalNotes.ts";
import type { StorageThread } from "./storageThreads.ts";

const LOOKED_AT_IN_A_FOLDER = 2_000;
/** What a removal that was cut off halfway through leaves behind has this at the end. */
const REMOVING = /\.removing-(?:.{6}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;

export interface FoundFolder {
  readonly kind: StorageEntry["kind"];
  /** Real, without links. */
  readonly path: string;
  readonly projectId: ProjectId | null;
  readonly project: string | null;
  readonly threads: ReadonlyArray<StorageThread>;
  readonly branch: string | null;
  /** Milliseconds. */
  readonly lastUsed: number | null;
  readonly isProject: boolean;
  readonly worktrees: number;
  readonly device: number;
  /** What worktrees of one repository have in common. Empty for others. */
  readonly repository: string;
}

export interface GitPlace {
  readonly kind: "clone" | "worktree";
  readonly admin: string;
  readonly common: string;
}

/** What `.git` of this very folder says, read from its files: hundreds are looked at. */
export const readGitPlace = Effect.fnUntraced(
  function* (folder: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dotGit = path.join(folder, ".git");
    const info = yield* fileSystem.lstat(dotGit);
    if (info.type === "Directory") {
      return { kind: "clone", admin: dotGit, common: dotGit } satisfies GitPlace;
    }
    if (info.type !== "File") return null;
    const text = (yield* fileSystem.readFileString(dotGit)).replace(/[\r\n]+$/u, "");
    if (!text.startsWith("gitdir: ") || isNetworkPath(text.slice(8))) return null;
    const admin = path.resolve(folder, text.slice(8));
    // Submodules have a file as well, and belong to the checkout around them.
    if (path.basename(path.dirname(admin)) !== "worktrees") return null;
    const common = path.resolve(
      admin,
      (yield* fileSystem.readFileString(path.join(admin, "commondir"))).trim(),
    );
    return { kind: "worktree", admin, common } satisfies GitPlace;
  },
  Effect.orElseSucceed(() => null),
);

/** Where a repository wrote down its worktrees, also those on a disk that isn't there. */
export const registeredWorktrees = Effect.fnUntraced(function* (common: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = path.join(common, "worktrees");
  const names = yield* fileSystem
    .readDirectory(folder)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const found = yield* Effect.forEach(
    names,
    (name) =>
      fileSystem.readFileString(path.join(folder, name, "gitdir")).pipe(
        Effect.map((text) =>
          path.dirname(path.resolve(folder, name, text.replace(/[\r\n]+$/u, ""))),
        ),
        Effect.option,
      ),
    { concurrency: 8 },
  );
  return found.flatMap(Option.toArray);
});

/** The clones, worktrees and other folders of this computer that belong to what the app knows. */
export const findFolders = Effect.fn("storage.findFolders")(function* (input: {
  readonly settings: ServerSettings;
  readonly threads: ReadonlyArray<StorageThread>;
}) {
  const { settings, threads } = input;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { baseDir, stateDir, worktreesDir } = yield* ServerConfig.ServerConfig;
  const removals = readRemovals(stateDir);
  const home = yield* HostProcess.HomeDirectory;
  const environment = yield* HostProcess.Environment;
  const agentFolder = yield* AgentFolder.AgentFolder;
  const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const { folder: ownFolder } = yield* agentFolder.place;

  const realFolder = Effect.fnUntraced(
    function* (target: string) {
      if (isWslSharePath(target) || isNetworkPath(target)) return null;
      const real = yield* fileSystem.realPath(target);
      if (isAside(removals, real)) return null;
      const info = yield* fileSystem.stat(real);
      return info.type === "Directory" ? { path: real, device: Number(info.dev) } : null;
    },
    Effect.orElseSucceed(() => null),
  );
  /** Folders in this one. Links are left out: what they lead to is listed where it is. */
  const childrenOf = Effect.fnUntraced(function* (parent: string) {
    const entries = yield* fileSystem
      .readDirectoryEntries(parent)
      .pipe(Effect.orElseSucceed(() => []));
    return entries
      .filter(({ type }) => type === "Directory")
      .slice(0, LOOKED_AT_IN_A_FOLDER)
      .map(({ name }) => path.join(parent, name))
      .filter((folder) => !isAside(removals, folder));
  });
  const isInside = (parent: string, target: string) => {
    const relative = path.relative(parent, target);
    return relative !== "" && !path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..";
  };
  const identityOf = (folder: string) =>
    identities.resolve(folder).pipe(
      Effect.map((identity) =>
        identity === null ? null : repositoryGroupingKeyOf(identity).toLowerCase(),
      ),
      Effect.orElseSucceed(() => null),
    );

  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const rows = yield* projectStore.list({ includeDeleted: true });
  const projects = rows.toSorted(
    (left, right) => Number(left.deletedAt !== null) - Number(right.deletedAt !== null),
  );
  const projectById = new Map(projects.map((project) => [project.projectId, project]));
  type Project = (typeof projects)[number];
  const byRepository = new Map<string, Project>();
  const byIdentity = new Map<string, Project>();
  const liveRoots: string[] = [];
  const parents = new Set<string>();
  const checkouts = new Map<string, { readonly device: number; readonly git: GitPlace }>();
  const repositories = new Set<string>();

  const addCheckout = Effect.fnUntraced(function* (target: string) {
    const real = yield* realFolder(target);
    if (real === null) return null;
    const known = checkouts.get(real.path);
    if (known !== undefined) return known.git;
    const git = yield* readGitPlace(real.path);
    if (git === null) return null;
    checkouts.set(real.path, { device: real.device, git });
    repositories.add(git.common);
    return git;
  });

  yield* Effect.forEach(
    projects,
    (project) =>
      Effect.gen(function* () {
        const root = yield* realFolder(project.workspaceRoot);
        if (root === null) return;
        if (project.deletedAt === null) liveRoots.push(root.path);
        // A project can be a folder further down in its repository.
        for (let folder = root.path; ; folder = path.dirname(folder)) {
          const git = yield* addCheckout(folder);
          if (git !== null) {
            if (!byRepository.has(git.common)) byRepository.set(git.common, project);
            const identity = yield* identityOf(folder);
            if (identity !== null && !byIdentity.has(identity)) byIdentity.set(identity, project);
            parents.add(path.dirname(folder));
            return;
          }
          if (isFilesystemRoot(folder, path)) return;
        }
      }),
    { discard: true },
  );
  yield* Effect.forEach(
    threads.flatMap(({ folder }) => (folder === null ? [] : [folder])),
    addCheckout,
    { concurrency: 8, discard: true },
  );

  // Clones beside the known ones are found by the address they came from.
  const clones = resolveWorktreesDirectory(clonesSetting(settings), "", path, home);
  for (const folder of [clones, path.join(ownFolder, "projects"), path.join(baseDir, "projects")]) {
    const real = folder ? yield* realFolder(folder) : null;
    if (real !== null) parents.add(real.path);
  }
  const strangers = new Set<string>();
  yield* Effect.forEach(
    [...parents],
    (parent) =>
      Effect.gen(function* () {
        for (const folder of yield* childrenOf(parent)) {
          if (checkouts.has(folder)) continue;
          const git = yield* readGitPlace(folder);
          if (git?.kind !== "clone") continue;
          const identity = yield* identityOf(folder);
          if (identity !== null && byIdentity.has(identity)) yield* addCheckout(folder);
          else if (isInside(ownFolder, folder)) strangers.add(folder);
        }
      }),
    { concurrency: 4, discard: true },
  );

  // As far down as worktrees go there: <repository>/<branch>, or one directly.
  const managed = yield* Effect.forEach(
    managedWorktreesDirectories(settings, worktreesDir, path, home),
    realFolder,
  );
  for (const root of managed) {
    if (root === null || isFilesystemRoot(root.path, path)) continue;
    for (const folder of yield* childrenOf(root.path)) {
      if ((yield* addCheckout(folder)) !== null) continue;
      const below = yield* childrenOf(folder);
      const plain = yield* Effect.filter(below, (one) =>
        Effect.map(addCheckout(one), (git) => git === null),
      );
      if (below.length > 0 && plain.length < below.length)
        for (const one of plain) strangers.add(one);
      else strangers.add(folder);
    }
  }
  const scratch = yield* realFolder(scratchFolderRoot(baseDir, path));
  if (scratch !== null) for (const one of yield* childrenOf(scratch.path)) strangers.add(one);
  const worktreesOf = new Map<string, number>();
  for (const common of repositories) {
    const registered = yield* registeredWorktrees(common);
    worktreesOf.set(common, registered.length);
    yield* Effect.forEach(registered, addCheckout, { concurrency: 8, discard: true });
  }

  const threadsByFolder = new Map<string, StorageThread[]>();
  for (const thread of threads) {
    const real = thread.folder === null ? null : yield* realFolder(thread.folder);
    if (real === null) continue;
    const others = threadsByFolder.get(real.path);
    if (others === undefined) threadsByFolder.set(real.path, [thread]);
    else others.push(thread);
  }
  const usedAt = Effect.fnUntraced(function* (admin: string) {
    const times = yield* Effect.forEach(["HEAD", "index", path.join("logs", "HEAD")], (name) =>
      fileSystem.stat(path.join(admin, name)).pipe(
        Effect.map(({ mtime }) => Option.getOrNull(mtime)?.getTime() ?? 0),
        Effect.orElseSucceed(() => 0),
      ),
    );
    return Math.max(...times) || null;
  });
  const nameOf = (project: Project | undefined) => ({
    projectId: project?.projectId ?? null,
    project: project?.title ?? null,
  });

  const found: FoundFolder[] = yield* Effect.forEach(
    checkouts,
    ([folder, { device, git }]) =>
      Effect.gen(function* () {
        const own = threadsByFolder.get(folder) ?? [];
        const identity = byRepository.has(git.common) ? null : yield* identityOf(folder);
        const project =
          byRepository.get(git.common) ??
          (identity === null ? undefined : byIdentity.get(identity)) ??
          (own[0] && projectById.get(own[0].projectId));
        const head = yield* fileSystem
          .readFileString(path.join(git.admin, "HEAD"))
          .pipe(Effect.orElseSucceed(() => ""));
        return {
          kind: git.kind,
          path: folder,
          ...nameOf(project),
          threads: own,
          branch: /^ref: refs\/heads\/(.+?)\s*$/.exec(head)?.[1] ?? null,
          lastUsed: own[0]?.lastUsed ?? (yield* usedAt(git.admin)),
          isProject: liveRoots.some((root) => root === folder || isInside(folder, root)),
          worktrees: git.kind === "clone" ? (worktreesOf.get(git.common) ?? 0) : 0,
          device,
          repository: git.common,
        } satisfies FoundFolder;
      }),
    { concurrency: 8 },
  );

  const plainFolder = Effect.fnUntraced(function* (
    kind: StorageEntry["kind"],
    target: string,
    own: ReadonlyArray<StorageThread>,
  ) {
    const real = yield* realFolder(target);
    if (real === null) return [];
    const project = own[0] && projectById.get(own[0].projectId);
    return [
      {
        kind,
        path: real.path,
        ...nameOf(project),
        threads: own,
        branch: null,
        lastUsed: own[0]?.lastUsed ?? null,
        isProject: false,
        worktrees: 0,
        device: real.device,
        repository: "",
      } satisfies FoundFolder,
    ];
  });
  for (const folder of strangers) {
    // One that holds something listed is not one thing.
    if ([...checkouts.keys()].some((one) => isInside(folder, one))) continue;
    found.push(...(yield* plainFolder("folder", folder, threadsByFolder.get(folder) ?? [])));
  }
  const shared = RUST_FOLDER_VARIABLES.map((name) => environment[name]).find(
    (folder) => folder !== undefined && path.isAbsolute(folder),
  );
  if (shared !== undefined && !found.some((one) => isInside(one.path, shared)))
    found.push(...(yield* plainFolder("builds", shared, [])));

  const threadsByName = Map.groupBy(threads, ({ id }) => agentFolder.nameOf(id));
  for (const root of yield* agentFolder.temporaryFolders) {
    for (const folder of yield* childrenOf(root)) {
      const name = path.basename(folder).replace(REMOVING, "");
      const own = threadsByName.get(name) ?? [];
      const isOurs = own.length > 0 || name === AgentFolder.SHARED_NAME;
      found.push(...(yield* plainFolder(isOurs ? "temporary" : "folder", folder, own)));
    }
  }
  return [...new Map(found.map((one) => [one.path, one])).values()];
});
