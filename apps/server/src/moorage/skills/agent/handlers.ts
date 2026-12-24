import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import {
  MoorageSkillInvalidBundleError,
  MoorageSkillNotFoundError,
  MoorageSkillRetiredError,
  type MoorageSkillScope,
  MoorageSkillUnavailableError,
} from "@t3tools/contracts/moorageSkills";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../../project/RepositoryIdentityResolver.ts";
import * as ProviderInstanceRegistry from "../../../provider/ProviderInstanceRegistry.ts";
import * as ProductStore from "../../products/ProductStore.ts";
import { normalizeAndValidatePath } from "../bundleValidation.ts";
import * as SkillStore from "../SkillStore.ts";
import {
  type ResolvedMoorageProject,
  resolveMoorageProjectForWorkspaceRoot,
} from "../threadProject.ts";
import { MoorageSkillsToolkit } from "./tools.ts";

const NAME_MAX = 120;
const UNREGISTERED_PROJECT = "__unregistered__";

const agentActor = (input: {
  readonly agent: string;
  readonly client: string;
  readonly threadTitle: string | undefined;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): MoorageWorkActor => {
  const title = input.threadTitle?.trim();
  const named = title ? `${input.agent} in “${title}”` : input.agent;
  return {
    type: "agent",
    name: named.length <= NAME_MAX ? named : `${named.slice(0, NAME_MAX - 2)}…”`,
    client: input.client.slice(0, NAME_MAX),
    thread: { environmentId: input.environmentId, threadId: input.threadId },
  };
};

const isSkillVisibleToProject = (
  scope: MoorageSkillScope,
  project: ResolvedMoorageProject | null,
): boolean => {
  if (scope.kind === "shared") return true;
  if (project === null) return false;
  if (scope.kind === "product") return scope.slug === project.productSlug;
  return scope.slug === project.projectSlug;
};

const make = Effect.gen(function* () {
  const store = yield* Effect.serviceOption(SkillStore.SkillStore);
  const products = yield* Effect.serviceOption(ProductStore.ProductStore);
  const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
  const resolver = yield* Effect.serviceOption(
    RepositoryIdentityResolver.RepositoryIdentityResolver,
  );
  const providers = yield* Effect.serviceOption(ProviderInstanceRegistry.ProviderInstanceRegistry);

  const skills = Effect.fn("SkillTools.skills")(function* () {
    yield* McpInvocationContext.requireMcpCapability("skills");
    if (Option.isNone(store)) {
      return yield* new MoorageSkillUnavailableError({ operation: "elsewhere" });
    }
    return store.value;
  });

  const caller = Effect.fn("SkillTools.caller")(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext.pipe(
      Effect.flatMap((invocation) => McpInvocationContext.requireThreadScope(invocation, "Skills")),
    );
    const { threadId, providerInstanceId } = scope.thread;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
    const callProviders = Option.orElse(
      yield* Effect.serviceOption(ProviderInstanceRegistry.ProviderInstanceRegistry),
      () => providers,
    );
    const instance = Option.isNone(callProviders)
      ? undefined
      : yield* callProviders.value.getInstance(providerInstanceId);
    const agent =
      instance?.displayName ||
      (instance === undefined ? undefined : PROVIDER_DISPLAY_NAMES[instance.driverKind]) ||
      providerInstanceId;
    return {
      environmentId: scope.environmentId,
      threadId,
      shell,
      actor: agentActor({
        agent,
        client: providerInstanceId,
        threadTitle: shell?.title,
        environmentId: scope.environmentId,
        threadId,
      }),
    };
  });

  const resolveThreadProject = Effect.fn("SkillTools.resolveThreadProject")(function* (
    shell: { readonly projectId: ProjectId; readonly worktreePath: string | null } | null,
  ) {
    if (shell === null) return null;
    const callProjects = Option.orElse(
      yield* Effect.serviceOption(ProjectService.ProjectService),
      () => projects,
    );
    const project = Option.isNone(callProjects)
      ? undefined
      : Option.getOrUndefined(
          yield* callProjects.value
            .getById(shell.projectId)
            .pipe(Effect.orElseSucceed(() => Option.none())),
        );
    const workspaceRoot = project?.workspaceRoot ?? shell.worktreePath;
    if (!workspaceRoot) return null;

    const callProducts = Option.orElse(
      yield* Effect.serviceOption(ProductStore.ProductStore),
      () => products,
    );
    const callResolver = Option.orElse(
      yield* Effect.serviceOption(RepositoryIdentityResolver.RepositoryIdentityResolver),
      () => resolver,
    );
    let lookup = resolveMoorageProjectForWorkspaceRoot(workspaceRoot);
    if (Option.isSome(callProducts)) {
      lookup = lookup.pipe(Effect.provideService(ProductStore.ProductStore, callProducts.value));
    }
    if (Option.isSome(callResolver)) {
      lookup = lookup.pipe(
        Effect.provideService(
          RepositoryIdentityResolver.RepositoryIdentityResolver,
          callResolver.value,
        ),
      );
    }
    return yield* lookup;
  });

  return {
    skill_list: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const service = yield* skills();
        const { shell } = yield* caller();
        const resolvedProject = yield* resolveThreadProject(shell);
        const projectSlug = resolvedProject?.projectSlug ?? UNREGISTERED_PROJECT;
        const resolved = yield* service.resolveForProject(projectSlug);
        const query = input.query?.toLowerCase();
        const matchesQuery = (name: string, description: string) =>
          query === undefined ||
          name.toLowerCase().includes(query) ||
          description.toLowerCase().includes(query);

        if (input.all !== true) {
          return {
            project: resolvedProject?.projectSlug ?? null,
            product: resolvedProject?.productSlug ?? null,
            skills: resolved.skills
              .filter((skill) => matchesQuery(skill.name, skill.description))
              .map((skill) => ({
                name: skill.name,
                scope: skill.scope,
                mode: skill.mode,
                effectiveRev: skill.effectiveRev,
                headRev: skill.headRev,
                stalePin: skill.stalePin,
                hasScripts: skill.hasScripts,
                description: skill.description,
              })),
          };
        }

        const resolvedByName = new Map(resolved.skills.map((skill) => [skill.name, skill]));
        const listed = yield* service.list({ includeRetired: false });
        return {
          project: resolvedProject?.projectSlug ?? null,
          product: resolvedProject?.productSlug ?? null,
          skills: listed.skills
            .filter((skill) => isSkillVisibleToProject(skill.scope, resolvedProject))
            .map((skill) => {
              const active = resolvedByName.get(skill.name);
              if (active !== undefined) {
                return {
                  name: active.name,
                  scope: active.scope,
                  mode: active.mode,
                  effectiveRev: active.effectiveRev,
                  headRev: active.headRev,
                  stalePin: active.stalePin,
                  hasScripts: active.hasScripts,
                  description: active.description,
                };
              }
              return {
                name: skill.name,
                scope: skill.scope,
                mode: "off" as const,
                effectiveRev: null,
                headRev: skill.headRev,
                stalePin: false,
                hasScripts: skill.hasScripts,
                description: skill.description,
              };
            })
            .filter((skill) => matchesQuery(skill.name, skill.description)),
        };
      }),
    ),
    skill_read: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const service = yield* skills();
        const { shell } = yield* caller();
        const resolvedProject = yield* resolveThreadProject(shell);
        const projectSlug = resolvedProject?.projectSlug ?? UNREGISTERED_PROJECT;
        const detail = yield* service.get(input.name);
        if (!isSkillVisibleToProject(detail.skill.scope, resolvedProject)) {
          return yield* new MoorageSkillNotFoundError({ skillName: input.name });
        }

        let targetRev: number;
        if (input.rev !== undefined) {
          targetRev = input.rev;
        } else {
          if (detail.skill.retiredAt !== null) {
            return yield* new MoorageSkillRetiredError({ skillName: input.name });
          }
          const resolved = yield* service.resolveForProject(projectSlug);
          const active = resolved.skills.find((skill) => skill.name === input.name);
          targetRev = active?.effectiveRev ?? detail.skill.headRev;
        }

        const revision = yield* service.getRevision({ name: input.name, rev: targetRev });
        if (input.path === undefined) {
          const skillMd = revision.files.find((file) => file.path === "SKILL.md")?.text ?? "";
          return {
            name: revision.name,
            rev: revision.rev,
            digest: revision.digest,
            description: revision.description,
            files: revision.files.map(({ path, executable }) => ({ path, executable })),
            skillMd,
          };
        }

        const normalized = normalizeAndValidatePath(input.path);
        if (normalized === null) {
          return yield* new MoorageSkillInvalidBundleError({
            path: input.path,
            reason: "invalid-path",
          });
        }
        const file = revision.files.find((entry) => entry.path === normalized);
        if (file === undefined) {
          return yield* new MoorageSkillInvalidBundleError({
            path: normalized,
            reason: "file-not-found",
          });
        }
        return {
          name: revision.name,
          rev: revision.rev,
          digest: revision.digest,
          path: file.path,
          executable: file.executable,
          text: file.text,
        };
      }),
    ),
    skill_propose: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        const service = yield* skills();
        const { actor } = yield* caller();
        const result = yield* service.propose(
          {
            name: input.name,
            ...(input.baseRevision === undefined ? {} : { baseRevision: input.baseRevision }),
            ...(input.scope === undefined ? {} : { scope: input.scope }),
            changes: input.changes,
            ...(input.description === undefined ? {} : { description: input.description }),
            ...(input.note === undefined ? {} : { note: input.note }),
          },
          actor,
        );
        if (result.status === "pending") {
          return {
            status: "pending" as const,
            proposalId: result.proposal.id,
            skillName: result.proposal.skillName,
            hasScripts: result.proposal.hasScripts,
            touchesAllowedTools: result.proposal.touchesAllowedTools,
            message: `Saved pending skill proposal ${result.proposal.id} for '${result.proposal.skillName}' awaiting human review.`,
          };
        }
        return {
          status: "published" as const,
          skillName: result.detail.skill.name,
          rev: result.detail.skill.headRev,
          digest: result.detail.skill.headDigest,
          message: `Published revision ${result.detail.skill.headRev} of '${result.detail.skill.name}'.`,
        };
      }),
    ),
  } satisfies McpToolAccess.Handlers<typeof MoorageSkillsToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(MoorageSkillsToolkit, make);
