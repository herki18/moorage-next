import {
  type MoorageResolvedSkill,
  type MoorageSkillFile,
  MoorageSkillUnavailableError,
} from "@t3tools/contracts/moorageSkills";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { normalizeSkillPath } from "@t3tools/shared/moorageSkillBundle";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import { forkParked } from "../../serverActivation.ts";
import { computeBundleDigest, computeResolvedSetDigest, skillFileOf } from "./bundleValidation.ts";
import { withSkillNote } from "./skillsText.ts";
import * as SkillSource from "./SkillSource.ts";
import * as worktreeStaging from "./worktreeStaging.ts";

const FRONTMATTER = /^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/;
const UNFINISHED = ".tmp-";
const PLUGIN_MANIFEST = `${JSON.stringify(
  { name: "moorage", version: "1.0.0", description: "Moorage managed skills" },
  null,
  2,
)}\n`;
/** A worktree nobody opened for a while can still link to a bundle. */
const KEEP_UNUSED_BUNDLES = Duration.days(30);

class SkillMaterializationError extends Schema.TaggedError<SkillMaterializationError>()(
  "SkillMaterializationError",
  { skillName: Schema.String, reason: Schema.Literals(["digest", "path"]) },
) {
  override get message(): string {
    return `The files of skill '${this.skillName}' can't be used (${this.reason}).`;
  }
}

interface PreparedSkills {
  /** The skills the agent finds by itself. */
  readonly inPlugin: ReadonlyArray<string>;
  /** A Claude plugin with every skill at `skills/<name>`. Another set is another folder. */
  readonly pluginDir: string | undefined;
}

/** Keeps skill versions as read-only folders on disk, and puts them where an agent looks. */
export class SkillMaterializer extends Context.Service<
  SkillMaterializer,
  {
    /** A skill that can't be put on disk is logged and left out; the others go on. */
    readonly prepare: (input: {
      readonly skills: ReadonlyArray<MoorageResolvedSkill>;
      /** Compares what is on disk with the version it should be. Once per session is enough. */
      readonly check: boolean;
      readonly place:
        | { readonly kind: "plugin" }
        | { readonly kind: "worktree"; readonly worktree: string; readonly projectRoot: string }
        | { readonly kind: "none" };
    }) => Effect.Effect<PreparedSkills, MoorageSkillUnavailableError>;
    /** The folder of one skill version, written or repaired when it is not as it should be. */
    readonly bundleFolder: (
      skill: {
        readonly digest: string;
        readonly files: ReadonlyArray<MoorageSkillFile>;
      },
      /** Where files that are not text come from, for a version this server's source lacks. */
      content?: SkillSource.SkillSource["Service"]["fileContent"],
    ) => Effect.Effect<string, MoorageSkillUnavailableError>;
  }
>()("t3/moorage/skills/SkillMaterializer") {}

/** Windows shells and interpreters stop at 260 characters, so folder names are short. */
const shortName = (digest: string) => digest.slice(0, 16);

const CODEX_SETTINGS = "agents/openai.yaml";

/** Offered only when a person picks it: Claude, Pi and Cursor read the first, Codex the second. */
const onRequest = (files: ReadonlyArray<MoorageSkillFile>): ReadonlyArray<MoorageSkillFile> => [
  ...files.flatMap((file) =>
    file.path === "SKILL.md"
      ? {
          ...file,
          text: file.text.replace(
            FRONTMATTER,
            (_, open: string, fields: string, close: string) =>
              `${open}${fields.replaceAll(/^disable-model-invocation[ \t]*:.*(?:\r?\n|$)/gm, "").trimEnd()}\ndisable-model-invocation: true${close}`,
          ),
        }
      : file.path === CODEX_SETTINGS
        ? []
        : file,
  ),
  {
    path: CODEX_SETTINGS,
    text: "policy:\n  allow_implicit_invocation: false\n",
    executable: false,
  },
];

const make = Effect.gen(function* () {
  const source = yield* SkillSource.SkillSource;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isWindows = (yield* HostProcess.Platform) === "win32";
  const root = path.join(stateDir, "moorage", "skills");
  const bundlesRoot = path.join(root, "bundles");
  const pluginsRoot = path.join(root, "claude");
  const lock = yield* KeyedLock.make<string>();
  const stage = yield* worktreeStaging.make(bundlesRoot);
  const used = new Set<string>();

  const isLink = (target: string) =>
    fileSystem.readLink(target).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );

  // A removal's own steps; its caller has the span.
  const unlock: (target: string) => Effect.Effect<void> = Effect.fnUntraced(
    function* (target) {
      if (yield* isLink(target)) return;
      if ((yield* fileSystem.stat(target)).type !== "Directory") return;
      yield* fileSystem.chmod(target, 0o755);
      const names = yield* fileSystem.readDirectory(target);
      yield* Effect.forEach(names, (name) => unlock(path.join(target, name)), { discard: true });
    },
    (effect) => Effect.ignore(effect),
  );

  const discard = Effect.fnUntraced(
    function* (target: string) {
      if (!isWindows) yield* unlock(target);
      yield* fileSystem.remove(target, { recursive: true, force: true });
    },
    (effect) => Effect.ignore(effect),
  );

  // On Windows a virus scanner that reads a new file stops the rename for a moment.
  const move = (from: string, to: string) =>
    isWindows
      ? fileSystem
          .rename(from, to)
          .pipe(Effect.retry({ times: 20, schedule: Schedule.spaced(Duration.millis(100)) }))
      : fileSystem.rename(from, to);

  const makeReadOnly = (target: string, mode: number) =>
    isWindows ? Effect.void : fileSystem.chmod(target, mode);

  /** Builds a folder beside its place and moves it there whole, so nobody reads half of one. */
  const put = Effect.fnUntraced(function* <E>(
    target: string,
    fill: (folder: string) => Effect.Effect<void, E>,
  ) {
    const parent = path.dirname(target);
    yield* fileSystem.makeDirectory(parent, { recursive: true });
    const fresh = yield* fileSystem.makeTempDirectory({ directory: parent, prefix: UNFINISHED });
    const old = `${fresh}-old`;
    yield* Effect.gen(function* () {
      yield* fill(fresh);
      yield* makeReadOnly(fresh, 0o555);
      if (yield* fileSystem.exists(target)) yield* move(target, old);
      yield* move(fresh, target);
    }).pipe(Effect.onExit(() => Effect.andThen(discard(fresh), discard(old))));
  });

  /** The digest of a folder as it is now; null for one that holds a link or can't be read. */
  const digestOnDisk = Effect.fnUntraced(
    function* (folder: string, files: ReadonlyArray<MoorageSkillFile>) {
      // Windows has no executable bit, so there the files say which ones should have it.
      const executable = new Set(files.flatMap((file) => (file.executable ? [file.path] : [])));
      const found: Array<MoorageSkillFile> = [];
      for (const name of yield* fileSystem.readDirectory(folder, { recursive: true })) {
        const entry = path.join(folder, name);
        if (yield* isLink(entry)) return null;
        const info = yield* fileSystem.stat(entry);
        if (info.type === "Directory") continue;
        const filePath = name.replaceAll("\\", "/");
        found.push(
          skillFileOf({
            path: filePath,
            data: yield* fileSystem.readFile(entry),
            executable: isWindows ? executable.has(filePath) : (info.mode & 0o111) !== 0,
          }),
        );
      }
      return computeBundleDigest(found);
    },
    Effect.orElseSucceed(() => null),
  );

  const writeFiles = Effect.fnUntraced(function* (
    folder: string,
    files: ReadonlyArray<MoorageSkillFile>,
    fileContent: SkillSource.SkillSource["Service"]["fileContent"],
  ) {
    const folders = new Set<string>();
    for (const file of files) {
      const target = path.join(folder, ...file.path.split("/"));
      const parent = path.dirname(target);
      if (parent !== folder) {
        yield* fileSystem.makeDirectory(parent, { recursive: true });
        for (let at = parent; at !== folder; at = path.dirname(at)) folders.add(at);
      }
      yield* file.binary === undefined
        ? fileSystem.writeFileString(target, file.text)
        : Effect.flatMap(fileContent(file.binary.digest), (content) =>
            fileSystem.writeFile(target, content),
          );
      yield* makeReadOnly(target, file.executable ? 0o555 : 0o444);
    }
    yield* Effect.forEach(folders, (entry) => makeReadOnly(entry, 0o555), { discard: true });
  });

  /** `check` false only looks whether the folder is there. */
  const bundle = Effect.fnUntraced(function* (input: {
    readonly folder: string;
    readonly check: boolean;
    readonly content?: SkillSource.SkillSource["Service"]["fileContent"] | undefined;
    readonly files: Effect.Effect<
      ReadonlyArray<MoorageSkillFile>,
      Effect.Error<ReturnType<typeof source.files>> | SkillMaterializationError
    >;
  }) {
    const target = path.join(bundlesRoot, input.folder);
    used.add(target);
    return yield* lock.withLock(
      target,
      Effect.gen(function* () {
        if (!input.check && (yield* fileSystem.exists(path.join(target, "SKILL.md")))) {
          return target;
        }
        const files = yield* input.files;
        if ((yield* digestOnDisk(target, files)) !== computeBundleDigest(files)) {
          yield* put(target, (folder) =>
            writeFiles(folder, files, input.content ?? source.fileContent),
          );
        }
        const now = yield* Clock.currentTimeMillis;
        yield* fileSystem.utimes(target, now / 1000, now / 1000).pipe(Effect.ignore);
        return target;
      }),
    );
  });

  const checkedFiles = Effect.fnUntraced(function* (
    skillName: string,
    digest: string,
    files: ReadonlyArray<MoorageSkillFile>,
  ) {
    if (files.some((file) => normalizeSkillPath(file.path) !== file.path)) {
      return yield* new SkillMaterializationError({ skillName, reason: "path" });
    }
    if (computeBundleDigest(files) !== digest) {
      return yield* new SkillMaterializationError({ skillName, reason: "digest" });
    }
    return files;
  });

  /** The files as they are on disk: each version's own, and a word from Moorage under SKILL.md. */
  const filesOnDisk = (...input: Parameters<typeof checkedFiles>) =>
    Effect.map(checkedFiles(...input), (files) =>
      files.map((file) =>
        file.path === "SKILL.md" ? { ...file, text: withSkillNote(file.text) } : file,
      ),
    );

  const skillFolder = (skill: MoorageResolvedSkill, check: boolean) => {
    const files = source
      .files(skill)
      .pipe(Effect.flatMap((found) => filesOnDisk(skill.name, skill.digest, found)));
    return skill.mode === "listed"
      ? bundle({ folder: shortName(skill.digest), check, files })
      : bundle({
          folder: `${shortName(skill.digest)}-r`,
          check,
          files: Effect.map(files, onRequest),
        });
  };

  const pluginIsRight = Effect.fnUntraced(
    function* (plugin: string, folders: ReadonlyMap<string, string>) {
      const holds = Effect.fnUntraced(function* (folder: string, names: Iterable<string>) {
        const found = yield* fileSystem.readDirectory(folder);
        return found.toSorted().join("\n") === [...names].toSorted().join("\n");
      });
      if (
        !(yield* holds(plugin, [".claude-plugin", "skills"])) ||
        !(yield* holds(path.join(plugin, ".claude-plugin"), ["plugin.json"])) ||
        !(yield* holds(path.join(plugin, "skills"), folders.keys())) ||
        (yield* fileSystem.readFileString(path.join(plugin, ".claude-plugin", "plugin.json"))) !==
          PLUGIN_MANIFEST
      ) {
        return false;
      }
      for (const [name, folder] of folders) {
        const entry = path.join(plugin, "skills", name);
        const right = isWindows
          ? (yield* digestOnDisk(entry, [])) === (yield* digestOnDisk(folder, []))
          : (yield* fileSystem.readLink(entry)) === folder;
        if (!right) return false;
      }
      return true;
    },
    Effect.orElseSucceed(() => false),
  );

  const plugin = Effect.fnUntraced(function* (
    digest: string,
    folders: ReadonlyMap<string, string>,
    check: boolean,
  ) {
    const target = path.join(pluginsRoot, shortName(digest));
    const manifest = [".claude-plugin", "plugin.json"] as const;
    used.add(target);
    return yield* lock.withLock(
      target,
      Effect.gen(function* () {
        const right = check
          ? yield* pluginIsRight(target, folders)
          : yield* fileSystem.exists(path.join(target, ...manifest));
        if (right) return target;
        yield* put(
          target,
          Effect.fnUntraced(function* (folder) {
            const skillsFolder = path.join(folder, "skills");
            yield* fileSystem.makeDirectory(path.join(folder, manifest[0]));
            yield* fileSystem.makeDirectory(skillsFolder);
            yield* fileSystem.writeFileString(path.join(folder, ...manifest), PLUGIN_MANIFEST);
            for (const [name, from] of folders) {
              const entry = path.join(skillsFolder, name);
              yield* isWindows ? fileSystem.copy(from, entry) : fileSystem.symlink(from, entry);
            }
            yield* makeReadOnly(path.join(folder, ...manifest), 0o444);
            yield* makeReadOnly(path.join(folder, manifest[0]), 0o555);
            yield* makeReadOnly(skillsFolder, 0o555);
          }),
        );
        return target;
      }),
    );
  });

  const prepare = Effect.fn("SkillMaterializer.prepare")(function* ({
    skills,
    check,
    place,
  }: Parameters<SkillMaterializer["Service"]["prepare"]>[0]) {
    const none: PreparedSkills = { inPlugin: [], pluginDir: undefined };
    if (place.kind === "none") return none;
    const ready = yield* Effect.forEach(
      skills,
      (skill) =>
        skillFolder(skill, check).pipe(
          Effect.map((folder) => Option.some({ skill, folder })),
          Effect.catchIf(
            (cause) => cause._tag !== "MoorageSkillUnavailableError",
            (cause) =>
              Effect.logWarning("Could not put a skill on disk.", {
                skill: skill.name,
                cause,
              }).pipe(Effect.as(Option.none())),
          ),
        ),
      { concurrency: 4 },
    );
    const entries = ready.flatMap(Option.toArray);
    const folders = new Map(entries.map(({ skill, folder }) => [skill.name, folder] as const));
    if (place.kind === "worktree") {
      yield* stage({ ...place, skills: folders });
      return none;
    }
    if (entries.length === 0) return none;
    // A version number alone changes nothing in the folder.
    const digest = computeResolvedSetDigest(
      entries.map(({ skill }) => ({ ...skill, effectiveRev: 0 })),
    );
    return yield* plugin(digest, folders, check).pipe(
      Effect.map((pluginDir) => ({ inPlugin: [...folders.keys()], pluginDir })),
      Effect.catch((cause) =>
        Effect.logWarning("Could not put a skill plugin on disk.", { cause }).pipe(Effect.as(none)),
      ),
    );
  });

  /** What earlier runs of the server left. Nothing it made since it started is touched. */
  const removeLeftovers = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const folder of [bundlesRoot, pluginsRoot]) {
      const names = yield* fileSystem
        .readDirectory(folder)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      for (const name of names) {
        const target = path.join(folder, name);
        yield* lock.withLock(
          target,
          Effect.gen(function* () {
            if (used.has(target)) return;
            if (folder === bundlesRoot && !name.startsWith(UNFINISHED)) {
              const { mtime } = yield* fileSystem.stat(target);
              const at = Option.match(mtime, {
                onNone: () => now,
                onSome: (date) => date.getTime(),
              });
              if (now - at < Duration.toMillis(KEEP_UNUSED_BUNDLES)) return;
            }
            yield* discard(target);
          }).pipe(Effect.ignore),
        );
      }
    }
  }).pipe(Effect.withSpan("SkillMaterializer.removeLeftovers"));
  yield* forkParked(removeLeftovers);

  return SkillMaterializer.of({
    prepare,
    bundleFolder: Effect.fn("SkillMaterializer.bundleFolder")(({ digest, files }, content) =>
      bundle({
        folder: shortName(digest),
        check: true,
        content,
        files: filesOnDisk(digest, digest, files),
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not put a skill on disk.", { digest, cause }).pipe(
            Effect.andThen(Effect.fail(new MoorageSkillUnavailableError({ operation: "query" }))),
          ),
        ),
      ),
    ),
  });
});

export const layer = Layer.effect(SkillMaterializer, make);
