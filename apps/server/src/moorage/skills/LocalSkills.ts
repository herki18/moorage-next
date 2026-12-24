import {
  MOORAGE_SKILL_MAX_BUNDLE_BYTES,
  MOORAGE_SKILL_MAX_FILE_BYTES,
  MOORAGE_SKILL_MAX_FILES,
  type MoorageLocalSkill,
  MoorageLocalSkillChangedError,
  type MoorageLocalSkillContent,
  type MoorageLocalSkillPlace,
  type MoorageLocalSkillReadInput,
  type MoorageLocalSkillsAddInput,
  type MoorageLocalSkillsList,
  MoorageSkillNameTakenError,
  type MoorageSkillLinkAddResult,
  MoorageSkillUnavailableError,
} from "@t3tools/contracts/moorageSkills";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  isLikelyExecutableScript,
  isSkillScript,
  normalizeSkillPath,
  normalizeSkillText,
} from "@t3tools/shared/moorageSkillBundle";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as ProductStore from "../products/ProductStore.ts";
import { checkoutKey } from "../products/repository.ts";
import { computeBundleDigest, skillFileOf, type SkillFileWithContent } from "./bundleValidation.ts";
import type { SkillFolder } from "./github/skillArchive.ts";
import { entryOf } from "./skillEntry.ts";
import * as SkillStore from "./SkillStore.ts";

/**
 * The skills agents on this server have by themselves, in a person's own folders and in the
 * repositories the app knows, to add them here in one go. Nothing is changed where they are.
 */
export class LocalSkills extends Context.Service<
  LocalSkills,
  {
    readonly list: Effect.Effect<MoorageLocalSkillsList, MoorageSkillUnavailableError>;
    readonly read: (
      input: MoorageLocalSkillReadInput,
    ) => Effect.Effect<
      MoorageLocalSkillContent,
      MoorageLocalSkillChangedError | MoorageSkillUnavailableError
    >;
    /** All of them or none. */
    readonly add: (
      input: MoorageLocalSkillsAddInput,
      by: MoorageWorkActor,
    ) => Effect.Effect<
      MoorageSkillLinkAddResult,
      MoorageLocalSkillChangedError | SkillStore.SkillChangeError
    >;
  }
>()("t3/moorage/skills/LocalSkills") {}

/** Where a folder is on the disk, whatever links lead to it, and the places people see it in. */
interface Found {
  readonly real: string;
  readonly places: ReadonlyArray<MoorageLocalSkillPlace>;
}

const SKILL_MD = "SKILL.md";
/** Not one of the rules for a skill: `detail` is open for more, and older apps show a general reason. */
const SKILL_MD_IS_LINK = "skill-md-is-link";
/** What a computer or Git adds by itself. Nobody misses it, so it is not named as left out. */
const NOT_OF_THE_SKILL = /^(?:\.git|node_modules|__MACOSX|\.DS_Store|Thumbs\.db|desktop\.ini)$/;
/** The copies of managed skills that agents get, on this server or one before it. */
const MANAGED = /[\\/]moorage[\\/]skills[\\/](?:bundles|claude)[\\/]/;
const MAX_LEFT_OUT = 200;
const ANY_EXECUTE_BIT = 0o111;

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const isWindows = (yield* HostProcess.Platform) === "win32";
  const store = yield* SkillStore.SkillStore;
  const products = yield* ProductStore.ProductStore;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;

  /** Empty for what is no folder or can't be read. */
  const namesIn = (folder: string) =>
    fileSystem.readDirectory(folder).pipe(
      Effect.map((names) => names.toSorted()),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
  const realPath = (target: string) =>
    fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => null));
  const shown = (folder: string) =>
    folder.startsWith(`${home}${path.sep}`) ? `~${folder.slice(home.length)}` : folder;

  /** The folders directly in `skills` that hold a skill. Agents look no deeper for a person's own. */
  const skillsIn = Effect.fnUntraced(function* (skills: string) {
    const names = (yield* namesIn(skills)).filter(
      (name) => !name.startsWith(".") && !NOT_OF_THE_SKILL.test(name),
    );
    return yield* Effect.filter(
      names.map((name) => path.join(skills, name)),
      (folder) =>
        fileSystem.exists(path.join(folder, SKILL_MD)).pipe(Effect.orElseSucceed(() => false)),
      { concurrency: 16 },
    );
  });
  /** `.claude`, `.agents`, `.codex` and so on: each agent has one, and new agents add theirs. */
  const agentFoldersIn = (root: string) =>
    Effect.map(namesIn(root), (names) =>
      names.filter((name) => name.startsWith(".")).map((name) => path.join(root, name)),
    );

  const repositories = Effect.gen(function* () {
    const rows = yield* projects.list();
    const byRoot = new Map(rows.map((row) => [row.workspaceRoot, row.title]));
    return yield* Effect.forEach(
      [...byRoot].filter(([root]) => root !== home),
      Effect.fnUntraced(function* ([root, title]) {
        const identity = yield* identities.resolve(root).pipe(Effect.orElseSucceed(() => null));
        const project =
          identity === null ? null : yield* products.projectOfRepository(checkoutKey(identity));
        return { root, repository: title, project: project?.slug ?? null };
      }),
      { concurrency: 8 },
    );
  });

  /** Every folder with a skill, once, however many links lead to it. */
  const find = Effect.gen(function* () {
    const own = yield* agentFoldersIn(home);
    const configured = (yield* namesIn(path.join(home, ".config"))).map((name) =>
      path.join(home, ".config", name),
    );
    const roots = [
      ...[...own, ...configured].flatMap((folder) => [
        { skills: path.join(folder, "skills"), repository: null, project: null },
        // OpenCode's older name for it.
        { skills: path.join(folder, "skill"), repository: null, project: null },
      ]),
      ...(yield* Effect.forEach(yield* repositories, ({ root, repository, project }) =>
        Effect.map(agentFoldersIn(root), (folders) =>
          [root, ...folders].map((folder) => ({
            skills: path.join(folder, "skills"),
            repository,
            project,
          })),
        ),
      )).flat(),
    ];
    const folders = (yield* Effect.forEach(
      roots,
      ({ skills, repository, project }) =>
        Effect.flatMap(skillsIn(skills), (inside) =>
          Effect.forEach(inside, (folder) =>
            Effect.map(realPath(folder), (real) => ({
              real,
              place: { path: shown(folder), repository, project },
            })),
          ),
        ),
      { concurrency: 8 },
    )).flat();
    const byFolder = new Map<string, Array<MoorageLocalSkillPlace>>();
    for (const { real, place } of folders) {
      if (real === null || MANAGED.test(`${real}${path.sep}`)) continue;
      const places = byFolder.get(real) ?? [];
      if (!places.some((other) => other.path === place.path)) places.push(place);
      byFolder.set(real, places);
    }
    return [...byFolder].map(([real, places]): Found => ({ real, places }));
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Could not look for the skills on this server.", { cause }).pipe(
        Effect.andThen(Effect.fail(new MoorageSkillUnavailableError({ operation: "query" }))),
      ),
    ),
  );

  const readSkill = Effect.fn("LocalSkills.readSkill")(function* ({ real, places }: Found) {
    const files: Array<SkillFileWithContent> = [];
    const leftOut: Array<string> = [];
    let tooLarge: SkillFolder["tooLarge"] = null;
    let bytes = 0;
    let skillMdIsLink = false;
    const leave = (name: string) => {
      if (leftOut.length < MAX_LEFT_OUT) leftOut.push(name);
    };
    const take = Effect.fnUntraced(function* (target: string, relative: string) {
      const kept = normalizeSkillPath(relative);
      const info = yield* fileSystem.stat(target);
      if (info.type !== "File" || kept === null) return leave(relative);
      if (Number(info.size) > MOORAGE_SKILL_MAX_FILE_BYTES) {
        tooLarge = "file-too-large";
        return;
      }
      const data = yield* fileSystem.readFile(target);
      bytes += data.byteLength;
      if (bytes > MOORAGE_SKILL_MAX_BUNDLE_BYTES) tooLarge = "bundle-too-large";
      else if (files.length === MOORAGE_SKILL_MAX_FILES) tooLarge = "too-many-files";
      else {
        const file = skillFileOf({ path: kept, data, executable: false });
        files.push({
          ...file,
          text: normalizeSkillText(kept, file.text),
          executable:
            (!isWindows && (info.mode & ANY_EXECUTE_BIT) !== 0) ||
            (isWindows && file.binary === undefined && isLikelyExecutableScript(kept, file.text)),
        });
      }
    });
    const walk: (folder: string, into: string) => Effect.Effect<void> = Effect.fnUntraced(
      function* (folder: string, into: string) {
        const names = (yield* namesIn(folder)).filter((name) => !NOT_OF_THE_SKILL.test(name));
        // SKILL.md first, so its name and description are known even when the rest is too large.
        for (const name of names.toSorted(
          (left, right) => Number(right === SKILL_MD) - Number(left === SKILL_MD),
        )) {
          if (tooLarge !== null) return;
          const target = path.join(folder, name);
          const relative = into === "" ? name : `${into}/${name}`;
          // A link can lead anywhere on this computer.
          if ((yield* realPath(target)) !== target) {
            leave(relative);
            skillMdIsLink ||= relative === SKILL_MD;
            continue;
          }
          const inside = yield* fileSystem.readDirectory(target).pipe(Effect.option);
          if (inside._tag === "None") {
            yield* take(target, relative).pipe(
              Effect.catch(() => Effect.sync(() => leave(relative))),
            );
          } else if (name.startsWith(".")) leave(`${relative}/`);
          else yield* walk(target, relative);
        }
      },
    );
    yield* walk(real, "");
    const folder: SkillFolder = { path: places[0]!.path, files, leftOut, tooLarge };
    return { folder, skillMdIsLink, digest: computeBundleDigest(files) };
  });

  const missing = (folder: string) => new MoorageLocalSkillChangedError({ path: folder });

  /** The skill as it was shown. A path that `find` does not give is not read. */
  const asShown = Effect.fnUntraced(function* (
    found: ReadonlyArray<Found>,
    input: MoorageLocalSkillReadInput,
  ) {
    const at = found.find(({ places }) => places.some((place) => place.path === input.path));
    if (at === undefined) return yield* missing(input.path);
    const { folder, digest } = yield* readSkill(at);
    if (digest !== input.digest) return yield* missing(input.path);
    return folder;
  });

  return LocalSkills.of({
    list: Effect.gen(function* () {
      const { skills: kept } = yield* store.list({ includeRetired: true });
      const digests = new Map<string, string>(kept.map((skill) => [skill.name, skill.headDigest]));
      const names = new Set(digests.keys());
      const read = yield* Effect.forEach(
        yield* find,
        (found) =>
          // Only what the list shows is kept: all files of all skills can be hundreds of megabytes.
          Effect.map(readSkill(found), ({ folder, skillMdIsLink, digest }) => {
            const { files, problem, ...entry } = entryOf(folder, names);
            const skill: MoorageLocalSkill = {
              ...entry,
              ...(skillMdIsLink ? { detail: SKILL_MD_IS_LINK } : {}),
              places: found.places,
              digest,
              fileCount: files.length,
              totalBytes: files.reduce(
                (sum, { text, binary }) => sum + (binary?.bytes ?? Buffer.byteLength(text)),
                0,
              ),
              hasScripts: files.some(isSkillScript),
              problem:
                problem === "name-taken" && digests.get(entry.name) === digest ? "kept" : problem,
            };
            return { skill, files: new Set(files.map((file) => computeBundleDigest([file]))) };
          }),
        { concurrency: 8 },
      );
      // A copy for one agent often lacks a file that another agent wants. The whole one stands for it.
      const whole: typeof read = [];
      for (const one of read.toSorted((left, right) => right.files.size - left.files.size)) {
        const { name, problem, places } = one.skill;
        // Of one that is too large only a part was read, and nothing is known of one without a name.
        const at =
          problem === "too-large" || name === ""
            ? -1
            : whole.findIndex(
                ({ skill, files }) =>
                  skill.name === name &&
                  skill.problem !== "too-large" &&
                  one.files.isSubsetOf(files),
              );
        const same = whole[at];
        if (same === undefined) whole.push(one);
        else
          whole[at] = {
            ...same,
            skill: { ...same.skill, places: [...same.skill.places, ...places] },
          };
      }
      return { skills: whole.map(({ skill }) => skill) };
    }).pipe(Effect.withSpan("LocalSkills.list")),

    read: Effect.fn("LocalSkills.read")(function* (input) {
      const { files } = yield* asShown(yield* find, input);
      return { files: files.map(({ content: _, ...file }) => file) };
    }),

    add: Effect.fn("LocalSkills.add")(function* ({ skills, ...settings }, by) {
      const found = yield* find;
      const inputs = yield* Effect.forEach(
        skills,
        Effect.fnUntraced(function* ({ scope, ...input }) {
          const folder = yield* asShown(found, input);
          const { name, problem } = entryOf(folder, new Set());
          // The list says why it can't be added.
          if (problem !== null) return yield* missing(input.path);
          return { name, files: folder.files, scope, ...settings };
        }),
      );
      const names = new Set<string>();
      for (const { name } of inputs) {
        if (names.has(name)) return yield* new MoorageSkillNameTakenError({ skillName: name });
        names.add(name);
      }
      return { skills: yield* store.createMany(inputs, by) };
    }),
  });
});

export const layer = Layer.effect(LocalSkills, make);
