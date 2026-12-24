import { PositiveInt, type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type MoorageResolvedSkill,
  type MoorageResolvedSkillSet,
  type MoorageSkillsForThreadInput,
  MoorageSkillName,
  MoorageSkillUnavailableError,
  type MoorageThreadSkills,
} from "@t3tools/contracts/moorageSkills";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as WorkspaceFolders from "../../workspace/WorkspaceFolders.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
import { checkoutKey } from "../products/repository.ts";
import { computeResolvedSetDigest } from "./bundleValidation.ts";
import * as SkillSource from "./SkillSource.ts";

interface FoundSkills {
  /** The Moorage Projects the folders belong to. */
  readonly projects: MoorageThreadSkills["projects"];
  readonly set: Pick<MoorageResolvedSkillSet, "setDigest" | "skills">;
}

type GivenSkills = NonNullable<MoorageThreadSkills["given"]>;

/** Finds the skills of a thread's Projects, and remembers what its turns worked with. */
export class ThreadSkills extends Context.Service<
  ThreadSkills,
  {
    /**
     * Folders to Projects to one set, as ThreadInstructions finds a thread's Projects. The first
     * folder's version wins for a skill in two sets. Null: no Project has any of them.
     */
    readonly resolve: (
      folders: ReadonlyArray<string>,
    ) => Effect.Effect<FoundSkills | null, MoorageSkillUnavailableError>;
    readonly forThread: (
      input: MoorageSkillsForThreadInput,
    ) => Effect.Effect<MoorageThreadSkills, MoorageSkillUnavailableError>;
    /** What the thread's conversation can say about skills that no longer holds for `skills`. */
    readonly outOfDate: (input: {
      readonly thread: Pick<OrchestrationV2AppThread, "id" | "lineage">;
      readonly skills: GivenSkills;
    }) => Effect.Effect<{
      /** A skill it had is gone, or was for a while. */
      readonly ended: boolean;
      /** The names of those it had in another version. */
      readonly changed: ReadonlyArray<string>;
    }>;
    /** Remembers what a turn that starts works with. */
    readonly received: (threadId: ThreadId, skills: GivenSkills) => Effect.Effect<void>;
  }
>()("t3/moorage/skills/ThreadSkills") {}

const GivenJson = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ name: MoorageSkillName, rev: PositiveInt })),
);
const encodeGiven = Schema.encodeSync(GivenJson);
const decodeGiven = Schema.decodeEffect(GivenJson);

const unavailable = () => new MoorageSkillUnavailableError({ operation: "query" });

const make = Effect.gen(function* () {
  const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
  // Each is missing where skills are not kept or did not open; threads go on without them.
  const source = yield* Effect.serviceOption(SkillSource.SkillSource);
  const database = yield* Effect.serviceOption(MoorageDatabase.MoorageDatabase);

  const resolve = Effect.fn("ThreadSkills.resolve")(function* (folders: ReadonlyArray<string>) {
    if (Option.isNone(source)) return null;
    const keys = yield* Effect.forEach([...new Set(folders)], (folder) =>
      identities.resolve(folder).pipe(
        Effect.map((identity) => (identity === null ? [] : [checkoutKey(identity)])),
        Effect.mapError(unavailable),
      ),
    );
    const found = yield* Effect.forEach([...new Set(keys.flat())], source.value.forRepository);
    const sets = found.filter((set) => set !== null);
    if (sets.length === 0) return null;
    const byName = new Map<string, MoorageResolvedSkill>();
    for (const skill of sets.flatMap((set) => set.skills)) {
      if (!byName.has(skill.name)) byName.set(skill.name, skill);
    }
    const skills = [...byName.values()];
    return {
      projects: [...new Set(sets.map((set) => set.project))],
      set: { setDigest: computeResolvedSetDigest(skills), skills },
    };
  });

  /** The folders RuntimePolicy gives the next turn. */
  const foldersOf = Effect.fnUntraced(function* (place: {
    readonly projectId: ProjectId;
    readonly worktreePath: string | null;
  }) {
    const root =
      place.worktreePath ??
      Option.getOrUndefined(yield* projects.get(place.projectId))?.workspaceRoot;
    const { folders } = yield* workspaceFolders
      .forThread(place)
      .pipe(Effect.orElseSucceed(() => ({ folders: [] })));
    return [...(root === undefined ? [] : [root]), ...folders.map(({ path }) => path)];
  });

  const latest = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (Option.isNone(database)) return undefined;
    const [row] = yield* database.value.sql<{
      readonly sequence: number;
      readonly given_json: string;
    }>`
      SELECT sequence, given_json FROM thread_skills
      WHERE thread_id = ${threadId} ORDER BY sequence DESC LIMIT 1
    `;
    return row;
  });

  /** The thread after those it was forked from: it starts with their conversation. */
  const conversationOf = Effect.fnUntraced(function* (
    thread: Pick<OrchestrationV2AppThread, "id" | "lineage">,
  ) {
    const ids = [thread.id];
    let at: typeof thread | null = thread;
    while (at !== null && at.lineage.relationshipToParent === "fork") {
      const parent: ThreadId | null = at.lineage.parentThreadId;
      if (parent === null || ids.includes(parent)) break;
      ids.unshift(parent);
      at = yield* threads.findThread(parent);
    }
    return ids;
  });

  return ThreadSkills.of({
    resolve,
    forThread: Effect.fn("ThreadSkills.forThread")(
      function* ({ threadId, projectId }) {
        const none = { projects: [], setDigest: null, skills: [], given: null, copy: null };
        if (Option.isNone(source)) return { kept: false, ...none };
        const thread =
          threadId === undefined ? undefined : ((yield* threads.findThread(threadId)) ?? undefined);
        const place =
          thread ?? (projectId === undefined ? null : { projectId, worktreePath: null });
        const found = place === null ? null : yield* resolve(yield* foldersOf(place));
        const row = threadId === undefined ? undefined : yield* latest(threadId);
        const copy = yield* source.value.copy;
        return {
          kept: source.value.linked !== true || copy !== null,
          ...none,
          ...(found === null ? {} : { projects: found.projects, ...found.set }),
          given: row === undefined ? null : yield* decodeGiven(row.given_json),
          copy,
        };
      },
      Effect.catch((cause) =>
        Effect.logWarning("Could not read the skills of a thread.", { cause }).pipe(
          Effect.andThen(Effect.fail(unavailable())),
        ),
      ),
    ),
    outOfDate: Effect.fn("ThreadSkills.outOfDate")(
      function* ({ thread, skills }) {
        if (Option.isNone(database)) return { ended: false, changed: [] };
        const { sql } = database.value;
        const rows = yield* Effect.forEach(
          yield* conversationOf(thread),
          (id) => sql<{ readonly given_json: string }>`
            SELECT given_json FROM thread_skills WHERE thread_id = ${id} ORDER BY sequence
          `,
        );
        const before = yield* Effect.forEach(rows.flat(), (row) => decodeGiven(row.given_json));
        const turns = [...before, skills].map(
          (turn) => new Set<string>(turn.map(({ name }) => name)),
        );
        const isMissingLater = (name: string, at: number) =>
          turns.slice(at + 1).some((later) => !later.has(name));
        return {
          ended: turns.some((turn, at) => [...turn].some((name) => isMissingLater(name, at))),
          changed: skills.flatMap(({ name, rev }) =>
            before.flat().some((other) => other.name === name && other.rev !== rev) ? [name] : [],
          ),
        };
      },
      Effect.catch((cause) =>
        Effect.logWarning("Could not read the skills a thread had.", { cause }).pipe(
          Effect.as({ ended: false, changed: [] }),
        ),
      ),
    ),
    received: Effect.fn("ThreadSkills.received")(
      function* (threadId, skills) {
        if (Option.isNone(database)) return;
        const { sql } = database.value;
        const json = encodeGiven(
          skills
            .map(({ name, rev }) => ({ name, rev }))
            .toSorted((left, right) => (left.name < right.name ? -1 : 1)),
        );
        const at = yield* Clock.currentTimeMillis;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            const row = yield* latest(threadId);
            if (row?.given_json === json) return;
            yield* sql`
              INSERT INTO thread_skills ${sql.insert({
                thread_id: threadId,
                sequence: (row?.sequence ?? 0) + 1,
                given_json: json,
                at,
              })}
            `;
          }),
        );
      },
      Effect.catch((cause) =>
        Effect.logWarning("Could not record the skills a thread got.", { cause }),
      ),
    ),
  });
});

export const layer = Layer.effect(ThreadSkills, make);

/** For the list of a thread's tools, which goes on without them. */
export const makeSkillsOf = Effect.map(
  Effect.serviceOption(ThreadSkills),
  (threadSkills) =>
    (input: {
      readonly threadId: ThreadId | undefined;
      readonly projectId: ProjectId | null;
    }): Effect.Effect<ReadonlyArray<MoorageResolvedSkill>> =>
      Option.isNone(threadSkills)
        ? Effect.succeed([])
        : threadSkills.value
            .forThread({
              ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
              ...(input.projectId === null ? {} : { projectId: input.projectId }),
            })
            .pipe(
              Effect.map(({ skills }) => skills),
              Effect.orElseSucceed(() => []),
            ),
);
