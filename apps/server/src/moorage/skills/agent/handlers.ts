import {
  type MoorageResolvedSkill,
  type MoorageSkillFile,
  MOORAGE_SKILL_MAX_FILE_BYTES,
  MoorageSkillInvalidBundleError,
  MoorageSkillUnavailableError,
} from "@t3tools/contracts/moorageSkills";
import { normalizeSkillPath, skillTextOf } from "@t3tools/shared/moorageSkillBundle";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import { makeCallingAgent } from "../../callingAgent.ts";
import { makeAskMainServer } from "../../mainServer/askMainServer.ts";
import * as PersonWords from "../PersonWords.ts";
import * as SkillMaterializer from "../SkillMaterializer.ts";
import * as SkillSource from "../SkillSource.ts";
import { skillNote, withoutSkillNote } from "../skillsText.ts";
import * as ThreadSkills from "../ThreadSkills.ts";
import { invalidRequest, newerVersion, skillsServed } from "./served.ts";
import { MoorageSkillsToolkit } from "./tools.ts";

const bareName = (name: string) => name.replace(/^\$?moorage:/, "");

const elsewhere = () => new MoorageSkillUnavailableError({ operation: "elsewhere" });

const listed = (skill: MoorageResolvedSkill) => ({
  name: skill.name,
  scope: skill.scope,
  mode: skill.mode,
  effectiveRev: skill.effectiveRev,
  headRev: skill.headRev,
  stalePin: skill.stalePin,
  hasScripts: skill.hasScripts,
  description: skill.description,
});

const make = Effect.gen(function* () {
  const ask = yield* makeAskMainServer;
  const main = yield* skillsServed;
  // Each is missing where this server has nothing of the kind.
  const source = yield* Effect.serviceOption(SkillSource.SkillSource);
  const threadSkills = yield* Effect.serviceOption(ThreadSkills.ThreadSkills);
  const materializer = yield* Effect.serviceOption(SkillMaterializer.SkillMaterializer);
  const caller = yield* makeCallingAgent("Skills");
  const checkouts = yield* Effect.serviceOption(ProjectService.ProjectService);
  const personWords = yield* Effect.serviceOption(PersonWords.PersonWords);
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const threadScope = McpInvocationContext.McpInvocationContext.pipe(
    Effect.flatMap((invocation) => McpInvocationContext.requireThreadScope(invocation, "Skills")),
  );

  /** What the thread has, from this server's own storage or from the copy it was sent. */
  const current = Effect.fn("SkillTools.current")(function* () {
    const { thread } = yield* threadScope;
    if (Option.isNone(threadSkills)) return yield* elsewhere();
    return yield* threadSkills.value.forThread({ threadId: thread.threadId });
  });

  /** The version asked for, or the one the thread has, or else the newest. */
  const version = Effect.fn("SkillTools.version")(function* (name: string, rev?: number) {
    const { projects, skills } = yield* current();
    const active = skills.find((skill) => skill.name === name);
    if (active === undefined || (rev !== undefined && rev !== active.effectiveRev)) {
      const { actor } = yield* caller();
      const asked = yield* ask(main.version, { projects, name, rev }, actor);
      const context = yield* Effect.context<
        McpInvocationContext.McpInvocationContext | ThreadManagementService.ThreadManagementService
      >();
      return {
        ...asked,
        content: (digest: string) =>
          ask(main.file, { projects, name, rev: asked.rev, digest }, actor).pipe(
            Effect.map(({ data }) => data),
            Effect.tapError((cause) =>
              Effect.logWarning("Could not get a file of a skill.", { name, cause }),
            ),
            Effect.mapError(() => new MoorageSkillUnavailableError({ operation: "query" })),
            Effect.provideContext(context),
          ),
      };
    }
    if (Option.isNone(source)) return yield* elsewhere();
    return {
      rev: active.effectiveRev,
      headRev: active.headRev,
      digest: active.digest,
      description: active.description,
      files: yield* source.value.files(active),
      content: undefined,
    };
  });

  /** A file the agent names instead of writing it out, only from its thread's own folder. */
  const fileOfThread = Effect.fn("SkillTools.fileOfThread")(function* (named: string) {
    const { thread } = yield* threadScope;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const shell = yield* threads
      .getThreadShell(thread.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    const project =
      shell === null || Option.isNone(checkouts)
        ? Option.none()
        : yield* checkouts.value
            .getById(shell.projectId)
            .pipe(Effect.orElseSucceed(() => Option.none()));
    const folder =
      shell?.worktreePath ?? Option.getOrUndefined(project)?.workspaceRoot ?? undefined;
    if (folder === undefined) return yield* invalidRequest("This thread has no folder of its own.");
    const read = Effect.gen(function* () {
      const root = yield* fileSystem.realPath(folder);
      const file = yield* fileSystem.realPath(path.resolve(root, named));
      const inside = path.relative(root, file);
      if (inside === "" || inside.startsWith("..") || path.isAbsolute(inside)) return null;
      const info = yield* fileSystem.stat(file);
      if (info.type !== "File") return null;
      if (info.size > BigInt(MOORAGE_SKILL_MAX_FILE_BYTES))
        return yield* new MoorageSkillInvalidBundleError({ path: named, reason: "file-too-large" });
      return yield* fileSystem.readFile(file);
    }).pipe(Effect.catchTags({ PlatformError: () => Effect.succeed(null) }));
    return (
      (yield* read) ??
      (yield* invalidRequest(`'${named}' is no file in this thread's folder, ${folder}.`))
    );
  });

  const folderOf = (skill: {
    readonly digest: string;
    readonly files: ReadonlyArray<MoorageSkillFile>;
    readonly content: SkillSource.SkillSource["Service"]["fileContent"] | undefined;
  }) =>
    Option.isNone(materializer)
      ? Effect.succeed(null)
      : materializer.value
          .bundleFolder(skill, skill.content)
          .pipe(Effect.orElseSucceed(() => null));

  return {
    skill_list: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        yield* McpInvocationContext.requireMcpCapability("skills");
        const { projects, skills } = yield* current();
        const others =
          input.all === true
            ? yield* ask(
                main.others,
                { projects, has: skills.map(({ name }) => name) },
                (yield* caller()).actor,
              )
            : [];
        const query = input.query?.toLowerCase() ?? "";
        return {
          projects,
          skills: [...skills.map(listed), ...others].filter((skill) =>
            `${skill.name}\n${skill.description}`.toLowerCase().includes(query),
          ),
        };
      }),
    ),
    skill_read: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        yield* McpInvocationContext.requireMcpCapability("skills");
        const name = bareName(input.name);
        const skill = yield* version(name, input.rev);
        if (input.path === undefined) {
          return {
            name,
            rev: skill.rev,
            description: skill.description,
            ...(skill.headRev > skill.rev ? { newer: newerVersion(skill.headRev) } : {}),
            folder: yield* folderOf(skill),
            files: skill.files.map(({ path, executable }) => ({ path, executable })),
            skillMd: skill.files.find((file) => file.path === "SKILL.md")?.text ?? "",
            note: skillNote,
          };
        }
        const path = normalizeSkillPath(input.path);
        const file = skill.files.find((entry) => entry.path === path);
        if (file === undefined)
          return yield* new MoorageSkillInvalidBundleError({
            path: input.path,
            reason: path === null ? "invalid-path" : "file-not-found",
          });
        if (file.binary !== undefined)
          return yield* invalidRequest(
            `${file.path} is not text (${file.binary.bytes} bytes). Read the skill without path: the file is in the folder that names.`,
          );
        const { text, executable } = file;
        return { name, rev: skill.rev, path: file.path, text, executable };
      }),
    ),
    skill_propose: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        yield* McpInvocationContext.requireMcpCapability("skills-propose");
        const { actor } = yield* caller();
        const name = bareName(input.name);
        if (input.withdraw === true) {
          if (input.changes !== undefined)
            return yield* invalidRequest("Pass either withdraw or changes, not both.");
          return yield* ask(main.withdraw, { name }, actor);
        }
        const { baseRevision, scope, note } = input;
        if (input.changes === undefined)
          return yield* invalidRequest("Pass the changes to suggest.");
        const changes = yield* Effect.forEach(
          input.changes,
          Effect.fnUntraced(function* (change) {
            if ("copyOf" in change) {
              const { copyOf, ...rest } = change;
              const data = yield* fileOfThread(copyOf);
              const text = change.path === "SKILL.md" ? skillTextOf(data) : null;
              return text === null ? { ...rest, data } : { ...rest, text: withoutSkillNote(text) };
            }
            return change.path === "SKILL.md" && "text" in change
              ? { ...change, text: withoutSkillNote(change.text) }
              : change;
          }),
        );
        const { projects } = yield* current();
        return yield* ask(
          main.propose,
          {
            projects,
            name,
            changes,
            ...(baseRevision === undefined ? {} : { baseRevision }),
            ...(scope === undefined ? {} : { scope }),
            ...(note === undefined ? {} : { note }),
          },
          actor,
        );
      }),
    ),
    skill_decide: McpToolAccess.writesWithCapability(({ proposalId, decision, words }) =>
      Effect.gen(function* () {
        yield* McpInvocationContext.requireMcpCapability("skills-propose");
        const { actor, threadId } = yield* caller();
        // Two computers' clocks differ, so the main server says for how long it waited, not since
        // when. Counted from after its answer, that is never earlier than the suggestion.
        const { forMs } = yield* ask(main.waiting, { proposalId, decision }, actor);
        const since = (yield* Clock.currentTimeMillis) - forMs;
        const said = Option.isNone(personWords)
          ? null
          : yield* personWords.value.said({ threadId, words, since });
        if (said === null)
          return yield* invalidRequest(
            "The person has not typed that sentence here since the suggestion was made. Pass their whole sentence. If there is none, say what it changes, ask in your reply and not with a question tool, and end your turn. Never answer for them.",
          );
        return yield* ask(main.decide, { proposalId, decision, said }, actor);
      }),
    ),
  } satisfies McpToolAccess.Handlers<typeof MoorageSkillsToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(MoorageSkillsToolkit, make);
