import {
  MOORAGE_SKILL_NAME_PATTERN,
  type MoorageSkillFile,
  MoorageSkillInvalidBundleError,
  type MoorageSkillInvalidBundleReason,
  type MoorageSkillLinkAddInput,
  type MoorageSkillLinkAddResult,
  type MoorageSkillLinkCheckInput,
  type MoorageSkillLinkCheckResult,
  type MoorageSkillLinkContent,
  type MoorageSkillLinkEntry,
  MoorageSkillLinkError,
  type MoorageSkillLinkReadInput,
  MoorageSkillNameTakenError,
  MoorageSkillRetiredError,
  type MoorageSkillUnavailableError,
} from "@t3tools/contracts/moorageSkills";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import {
  checkSkillBundle,
  isReservedSkillName,
  readSkillFrontmatter,
} from "@t3tools/shared/moorageSkillBundle";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SkillStore from "../SkillStore.ts";
import * as GitHubSkillSource from "./GitHubSkillSource.ts";
import type { SkillFolder } from "./skillArchive.ts";
import { parseSkillLink } from "./skillLink.ts";

type SkillLinkChangeError = MoorageSkillLinkError | SkillStore.SkillChangeError;

/** Skills from public repositories on GitHub: what a link holds, adding them, and newer versions. */
export class SkillLinks extends Context.Service<
  SkillLinks,
  {
    readonly read: (
      input: MoorageSkillLinkReadInput,
    ) => Effect.Effect<
      MoorageSkillLinkContent,
      MoorageSkillLinkError | MoorageSkillUnavailableError
    >;
    /** Adds the chosen skills at the commit that was shown: all of them or none. */
    readonly add: (
      input: MoorageSkillLinkAddInput,
      by: MoorageWorkActor,
    ) => Effect.Effect<MoorageSkillLinkAddResult, SkillLinkChangeError>;
    /** Looks where the skill came from, and suggests what is there when it is new. */
    readonly check: (
      input: MoorageSkillLinkCheckInput,
      by: MoorageWorkActor,
    ) => Effect.Effect<MoorageSkillLinkCheckResult, SkillLinkChangeError>;
  }
>()("t3/moorage/skills/github/SkillLinks") {}

const HOST = "github.com";
const REMEMBERED_LINKS = 50;
const NAMED_LEFT_OUT = 20;

/** Kept with the suggestion, for the person who decides on it. */
function leftOutNote(leftOut: ReadonlyArray<string>): string | undefined {
  if (leftOut.length === 0) return undefined;
  const named = leftOut.slice(0, NAMED_LEFT_OUT).map((path) => path.slice(0, 80));
  const more = leftOut.length - named.length;
  return `Left out, because a skill can't hold them: ${named.join(", ")}${more > 0 ? ` and ${more} more` : ""}.`;
}

const isTooLarge = (reason: MoorageSkillInvalidBundleReason) =>
  reason === "too-many-files" || reason === "file-too-large" || reason === "bundle-too-large";

const skillMdOf = (files: ReadonlyArray<MoorageSkillFile>) =>
  files.find((file) => file.path === "SKILL.md" && file.binary === undefined)?.text;

function entryOf(folder: SkillFolder, taken: ReadonlySet<string>): MoorageSkillLinkEntry {
  const { path, leftOut } = folder;
  const files = folder.files.map(({ content: _, ...file }): MoorageSkillFile => file);
  const skillMd = skillMdOf(files);
  const head = skillMd === undefined ? null : readSkillFrontmatter(skillMd);
  const written = head?.problem === null ? head.fields.name : undefined;
  const name = typeof written === "string" ? written : "";
  const { problem, notices, description } = checkSkillBundle(name, files);
  const entry = { path, name, description, files, notices, leftOut, detail: null };
  if (folder.tooLarge !== null || (problem !== null && isTooLarge(problem.reason)))
    return {
      ...entry,
      files: files.filter((file) => file.path === "SKILL.md"),
      problem: "too-large",
    };
  if (skillMd === undefined) return { ...entry, problem: "invalid", detail: "binary-content" };
  if (
    head?.problem === null &&
    (!MOORAGE_SKILL_NAME_PATTERN.test(name) || isReservedSkillName(name))
  )
    return { ...entry, problem: "invalid", detail: "invalid-name" };
  if (problem !== null) return { ...entry, problem: "invalid", detail: problem.reason };
  return { ...entry, problem: taken.has(name) ? "name-taken" : null };
}

const make = Effect.gen(function* () {
  const store = yield* SkillStore.SkillStore;
  const github = yield* GitHubSkillSource.make;

  const open = Effect.fn("SkillLinks.open")(function* (link: string) {
    const target = parseSkillLink(link);
    if (target === null) return yield* new MoorageSkillLinkError({ reason: "not-github" });
    const { ref, commit, path } = yield* github.resolve(target, target.rest);
    if (!target.file) return { target, ref, commit, within: { folder: path, only: false } };
    if (path !== "SKILL.md" && !path.endsWith("/SKILL.md"))
      return yield* new MoorageSkillLinkError({ reason: "no-skill" });
    const folder = path.slice(0, -"/SKILL.md".length);
    return { target, ref, commit, within: { folder, only: true } };
  });

  type OpenedLink = Effect.Success<ReturnType<typeof open>>;
  /** What `read` showed: its branch may have moved on by the time a person adds from it. */
  const shown = new Map<string, OpenedLink>();
  const shownKey = (link: string, commit: string) => `${commit} ${link}`;
  const remember = (link: string, opened: OpenedLink) => {
    const key = shownKey(link, opened.commit);
    shown.delete(key);
    shown.set(key, opened);
    const [oldest] = shown.keys();
    if (shown.size > REMEMBERED_LINKS && oldest !== undefined) shown.delete(oldest);
  };

  return SkillLinks.of({
    read: Effect.fn("SkillLinks.read")(function* ({ link }) {
      const opened = yield* open(link);
      const { target, ref, commit, within } = opened;
      const folders = yield* github.skills(target, commit, within);
      remember(link, opened);
      const { skills } = yield* store.list({ includeRetired: true });
      const taken = new Set<string>(skills.map((skill) => skill.name));
      return {
        repository: `${HOST}/${target.owner}/${target.name}`,
        ref,
        commit,
        skills: folders.map((folder) => {
          const entry = entryOf(folder, taken);
          // Repositories often keep the same skill once for each agent.
          if (entry.problem === null) taken.add(entry.name);
          return entry;
        }),
      };
    }),

    add: Effect.fn("SkillLinks.add")(function* (input, by) {
      const opened = shown.get(shownKey(input.link, input.commit)) ?? (yield* open(input.link));
      const { target, ref, within } = opened;
      if (opened.commit !== input.commit)
        return yield* new MoorageSkillLinkError({ reason: "not-on-a-branch" });
      const folders = yield* github.skills(target, input.commit, within);
      const inputs = yield* Effect.forEach(
        new Set(input.paths),
        Effect.fnUntraced(function* (path): Effect.fn.Return<
          SkillStore.SkillCreateInput,
          SkillLinkChangeError
        > {
          const folder = folders.find((each) => each.path === path);
          if (folder === undefined)
            return yield* new MoorageSkillLinkError({ reason: "not-found" });
          const { files } = folder;
          const { name, problem, detail } = entryOf(folder, new Set());
          if (folder.tooLarge !== null)
            return yield* new MoorageSkillInvalidBundleError({
              path: path || ".",
              reason: folder.tooLarge,
            });
          if (problem === "invalid" && detail === "invalid-name")
            return yield* new MoorageSkillInvalidBundleError({
              path: "SKILL.md",
              reason: "frontmatter-name-mismatch",
            });
          return {
            name,
            files,
            scope: input.scope,
            ...(input.initialMode === undefined ? {} : { initialMode: input.initialMode }),
            source: {
              repository: `${HOST}/${target.owner}/${target.name}`,
              path,
              ref,
              commit: input.commit,
            },
          };
        }),
      );
      const names = new Set<string>();
      for (const { name } of inputs) {
        if (names.has(name)) return yield* new MoorageSkillNameTakenError({ skillName: name });
        names.add(name);
      }
      return { skills: yield* store.createMany(inputs, by) };
    }),

    check: Effect.fn("SkillLinks.check")(function* ({ name }, by) {
      const { skill, revisions } = yield* store.get(name);
      const { source } = skill;
      if (source === null) return yield* new MoorageSkillLinkError({ reason: "no-source" });
      if (skill.retiredAt !== null) return yield* new MoorageSkillRetiredError({ skillName: name });
      const target = parseSkillLink(source.repository);
      if (target === null) return yield* new MoorageSkillLinkError({ reason: "not-found" });
      const { commit, path } = yield* github.resolve(target, source.ref.split("/"));
      // What is left over: the ref itself is gone, and only a shorter one matched.
      if (path !== "") return yield* new MoorageSkillLinkError({ reason: "not-found" });
      if (commit === source.commit) return { proposal: null };
      const [folder] = yield* github.skills(target, commit, { folder: source.path, only: true });
      if (folder === undefined) return yield* new MoorageSkillLinkError({ reason: "no-skill" });
      if (folder.tooLarge !== null)
        return yield* new MoorageSkillInvalidBundleError({
          path: source.path || ".",
          reason: folder.tooLarge,
        });
      const takenDigest = revisions.find((revision) => revision.rev === source.takenRev)?.digest;
      const proposal = yield* store.proposeFromSource(
        {
          name,
          files: folder.files,
          commit,
          changedHere: skill.headDigest !== takenDigest,
          expectedHeadRev: skill.headRev,
          note: leftOutNote(folder.leftOut),
        },
        by,
      );
      return { proposal };
    }),
  });
});

export const layer = Layer.effect(SkillLinks, make);
