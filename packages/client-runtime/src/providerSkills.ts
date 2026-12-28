import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MoorageResolvedSkill } from "@t3tools/contracts/moorageSkills";
import type { ProjectReadFileResult } from "@t3tools/contracts/project";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  isProviderWorkspaceSnapshotCurrent,
  isProviderWorkspaceSnapshotPending,
  PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS,
  type ServerProvider,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
} from "@t3tools/contracts/server";
import * as Atom from "effect/reactivity/Atom";

import { deadlineStore } from "./clock.ts";
import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import { canHideSkills } from "@t3tools/shared/moorageSkillList";
import { getProviderClient } from "./providerClients.ts";
import type { RetainedSkillMentions } from "./state/environmentServers.ts";
import { type AtomCommand, runAtomCommand } from "./state/runtime.ts";

export function providerSkillInstructions(
  file: Pick<ProjectReadFileResult, "contents" | "exists" | "truncated">,
): string | null {
  if (file.exists === false || file.truncated) return null;
  return maskMarkdownFrontmatter(file.contents).trim() || null;
}

/** A provider names a skill it keeps in memory with a URI (`acp://`, OpenCode's `skill://`). */
export function providerSkillHasFile(skill: Pick<ServerProviderSkill, "path">): boolean {
  return !/^[a-z][a-z\d+.-]*:\/\//i.test(skill.path);
}

export type ProviderSkillSourceKind =
  | "moorage"
  | "app"
  | "repo"
  | "project"
  | "personal"
  | "system"
  | "other";

function normalizePathSeparators(pathValue: string): string {
  return pathValue.replaceAll("\\", "/");
}

/** Lowercase before NFC: lowercasing can leave decomposed text, so composing comes last. */
export function providerSkillSearchText(value: string | undefined): string {
  return value?.toLowerCase().normalize("NFC") ?? "";
}

function skillNameKey({ name }: { readonly name: string }) {
  return providerSkillSearchText(name.trim());
}

export function dedupeProviderSkillsByName(
  skills: ReadonlyArray<ServerProviderSkill>,
): ServerProviderSkill[] {
  const seenNames = new Set<string>();
  return skills.filter((skill) => {
    const normalizedName = skillNameKey(skill);
    if (seenNames.has(normalizedName)) {
      return false;
    }
    seenNames.add(normalizedName);
    return true;
  });
}

/**
 * Exclude disabled and agent-only skills (Claude Code's `user-invocable: false`).
 * Skills the agent cannot start on its own can still be invoked by users in the provider's native form.
 */
export function isProviderSkillUserInvocable(
  skill: Pick<ServerProviderSkill, "enabled" | "userInvocable">,
): boolean {
  return skill.enabled && skill.userInvocable !== false;
}

export function getProviderSkillsForSlashMenu(
  skills: ReadonlyArray<ServerProviderSkill>,
  showSkillsInSlashMenu: boolean,
): ServerProviderSkill[] {
  return showSkillsInSlashMenu
    ? dedupeProviderSkillsByName(skills.filter(isProviderSkillUserInvocable))
    : [];
}

/** Set on a managed skill whose agent no longer has its own one: the name that one's command has. */
interface ReplacingSkill {
  readonly inPlaceOf?: string | undefined;
}

/** Claude Code drops this prefix from a synced skill's command unless another command has the short name. */
const SYNCED_SKILL_PREFIX = "anthropic-skills:";

/**
 * Claude Code lists each user-invocable skill as a native command too; those stay hidden even when skills are.
 * Providers whose same-named commands run natively keep them, and `dedupeSlashMenuItems` drops the skill instead.
 * A provider's own `/model` never shows, since every client offers T3's.
 * Pi can list an extension command and a prompt template under one name. It runs the first, and menus need unique rows.
 */
export function getProviderSlashCommandsForSlashMenu(
  slashCommands: ReadonlyArray<ServerProviderSlashCommand>,
  skills: ReadonlyArray<ServerProviderSkill & ReplacingSkill>,
  driver: ServerProvider["driver"],
  showSkillsInSlashMenu = true,
): ReadonlyArray<ServerProviderSlashCommand> {
  const hidden = new Set(skills.flatMap(({ inPlaceOf }) => inPlaceOf ?? []));
  const seenNames = new Set<string>();
  const commands = slashCommands.filter((command) => {
    const key = skillNameKey(command);
    if (key === "model" || hidden.has(key) || seenNames.has(command.name)) return false;
    seenNames.add(command.name);
    return true;
  });
  if (showSkillsInSlashMenu && getProviderClient(driver)?.nativeCommandsShadowSkills) {
    return commands;
  }

  const skillNames = new Set(skills.filter(isProviderSkillUserInvocable).map(skillNameKey));
  const commandNames = new Set(commands.map(skillNameKey));
  return commands.filter((command) => {
    const name = skillNameKey(command);
    const syncedName = `${SYNCED_SKILL_PREFIX}${name}`;
    return !skillNames.has(name) && (!skillNames.has(syncedName) || commandNames.has(syncedName));
  });
}

export function dedupeSlashMenuItems<
  T extends {
    readonly type: string;
    readonly command?: string | ServerProviderSlashCommand;
    readonly skill?: ServerProviderSkill;
  },
>(items: T[]): T[] {
  const commands = new Set<string>();
  for (const item of items) {
    if (item.type === "provider-slash-command" && typeof item.command === "object") {
      commands.add(skillNameKey(item.command));
    }
  }
  return items.filter((item) => !item.skill || !commands.has(skillNameKey(item.skill)));
}

type SlashMenuOverrides = Readonly<Record<string, boolean>>;

const SLASH_MENU_HIDDEN_BY_DEFAULT: ReadonlySet<string> = new Set([
  // Same as `/side`.
  "btw",
  // Claude's own descriptions call these removed, renamed or server-only.
  "agents",
  "extra-usage",
  "__remote-workflow",
  "workflow-launch-exec",
  // T3 Code has its own control.
  "effort",
  "fast",
  "autocompact",
  "usage",
  "rename",
  // These act on the provider's own terminal or desktop app.
  "color",
  "focus",
  "built-in-browser",
  "computer-use",
  "create-statusline",
  "work-pets:create-pet",
  "work-pets:pets",
  "work-pets:update-pet",
]);

/** One name is one entry across providers and accounts, whether it is listed as a command or a skill. */
export function slashMenuCommandKey(name: string): string {
  const key = providerSkillSearchText(name.trim());
  return key.startsWith(SYNCED_SKILL_PREFIX) ? key.slice(SYNCED_SKILL_PREFIX.length) : key;
}

export function isSlashMenuCommandShown(overrides: SlashMenuOverrides, name: string): boolean {
  const key = slashMenuCommandKey(name);
  return overrides[key] ?? !SLASH_MENU_HIDDEN_BY_DEFAULT.has(key);
}

/** Drops overrides that match the default, so "reset" is an empty record. */
export function setSlashMenuCommandsShown(
  overrides: SlashMenuOverrides,
  names: ReadonlyArray<string>,
  shown: boolean,
): Record<string, boolean> {
  const next = { ...overrides };
  for (const name of names) {
    const key = slashMenuCommandKey(name);
    if (shown === !SLASH_MENU_HIDDEN_BY_DEFAULT.has(key)) delete next[key];
    else next[key] = shown;
  }
  return next;
}

/** Hidden commands still run, so typing one's whole name brings it back. */
export function filterSlashMenuItems<
  T extends {
    readonly command?: string | ServerProviderSlashCommand;
    readonly skill?: ServerProviderSkill;
  },
>(items: ReadonlyArray<T>, overrides: SlashMenuOverrides, query: string): T[] {
  const typed = [query, query.replace(/^skill:/iu, "")].map(slashMenuCommandKey);
  return items.filter((item) => {
    const name =
      item.skill?.name ?? (typeof item.command === "object" ? item.command.name : item.command);
    return (
      name === undefined ||
      isSlashMenuCommandShown(overrides, name) ||
      typed.includes(slashMenuCommandKey(name))
    );
  });
}

/** Where a server keeps managed skills. An agent that follows the link lists them by this path. */
const MANAGED_SKILL_STORE = /\/moorage\/skills\/(?:bundles|claude)\/[0-9a-f]{16,}(?:-r)?\//;

export function resolveProviderSkillSourceKind(
  skill: Pick<ServerProviderSkill, "path" | "scope"> & { readonly name?: string | undefined },
): ProviderSkillSourceKind {
  const normalizedPath = normalizePathSeparators(skill.path);
  const normalizedScope = skill.scope?.trim().toLowerCase();
  if (
    normalizedScope === "moorage" ||
    skill.name?.toLowerCase().startsWith("moorage:") ||
    MANAGED_SKILL_STORE.test(normalizedPath)
  ) {
    return "moorage";
  }
  if (normalizedPath.includes("/.codex/plugins/") || normalizedPath.includes("/.agents/plugins/")) {
    return "app";
  }

  switch (normalizedScope) {
    case "repo":
    case "repository":
      return "repo";
    case "project":
    case "workspace":
    case "local":
      return "project";
    case "user":
    case "personal":
      return "personal";
    case "system":
      return "system";
    case undefined:
    case "":
      return "other";
    default:
      return "other";
  }
}

/** The link to a managed skill in a thread's folder, or the copy of it that Windows gets. */
const STAGED_SKILL = /\/\.agents\/skills\/moorage-([a-z0-9-]+)\/SKILL\.md$/i;

/**
 * An agent's skills with the managed ones its thread gets, for the `$` and `/` menus. A managed one
 * is `moorage:<name>`, so it never stands for a person's own skill of the same name; only its own
 * copies are left out.
 */
export function mergeMoorageSkillsIntoProviderSkills<Skill extends ProviderMentionSkill>(
  providerSkills: ReadonlyArray<Skill>,
  managed:
    | {
        readonly skills: ReadonlyArray<
          Pick<
            MoorageResolvedSkill,
            "name" | "description" | "mode" | "effectiveRev" | "replacesOwn"
          >
        >;
      }
    | null
    | undefined,
  /** The agent a menu is for, to leave out what it no longer has. A sent message can still name that. */
  driver?: string,
): Array<Skill | (ServerProviderSkill & ReplacingSkill)> {
  if (!managed) return [...providerSkills];
  const names = new Set<string>(managed.skills.map((skill) => skill.name));
  const hides = driver !== undefined && canHideSkills(driver);
  const replacing = new Set<string>(
    managed.skills.flatMap(({ name, replacesOwn }) => (replacesOwn && hides ? [name] : [])),
  );
  // Claude also refuses a command with the name of a hidden skill, be it a person's or built in.
  const replaced = new Set(driver === "claudeAgent" ? replacing : []);
  const own = providerSkills.filter((skill) => {
    const path = normalizePathSeparators(skill.path ?? "");
    if (MANAGED_SKILL_STORE.test(path)) return false;
    const staged = STAGED_SKILL.exec(path)?.[1];
    if (staged !== undefined && staged === skill.name) return !names.has(skill.name);
    const key = skillNameKey(skill);
    if (replacing.has(key)) {
      replaced.add(key);
      return false;
    }
    return !(skill.name.startsWith("moorage:") && names.has(skill.name.slice("moorage:".length)));
  });
  return [
    ...managed.skills.map((skill): ServerProviderSkill & ReplacingSkill => ({
      name: `moorage:${skill.name}`,
      displayName: `moorage:${skill.name}`,
      description: skill.description,
      shortDescription: skill.description,
      path: `moorage://skills/${skill.name}@v${skill.effectiveRev}`,
      scope: "moorage",
      enabled: true,
      userInvocable: true,
      ...(skill.mode === "on_request" ? { userInvocationOnly: true } : {}),
      ...(replaced.has(skill.name) ? { inPlaceOf: skill.name } : {}),
    })),
    ...own,
  ];
}

function resolveProviderWorkspaceSnapshot(
  provider: ServerProvider,
  cwd: string | null | undefined,
) {
  if (!cwd) return undefined;
  return provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd);
}

function hasCompleteProviderWorkspaceSnapshot(
  provider: ServerProvider | null | undefined,
  cwd: string | null | undefined,
): boolean {
  const snapshot = provider && resolveProviderWorkspaceSnapshot(provider, cwd);
  return Boolean(snapshot && !isProviderWorkspaceSnapshotPending(snapshot));
}

function hasCurrentProviderWorkspaceSnapshot(
  provider: ServerProvider | null | undefined,
  cwd: string | null | undefined,
  nowMs: number,
): boolean {
  const snapshot = provider && resolveProviderWorkspaceSnapshot(provider, cwd);
  return Boolean(
    snapshot &&
    !isProviderWorkspaceSnapshotPending(snapshot) &&
    isProviderWorkspaceSnapshotCurrent(snapshot, nowMs),
  );
}

// The agent reloads skills on these, but the composer's per-cwd skill list is cached separately.
const SKILL_RELOAD_COMMANDS = new Set(["/reload-skills", "/reload-plugins"]);

export function isSkillReloadCommand(prompt: string): boolean {
  return SKILL_RELOAD_COMMANDS.has(prompt.trim().toLowerCase());
}

export function resolveProviderSkillsForCwd(
  provider: ServerProvider,
  cwd: string | null | undefined,
): ServerProvider["skills"] {
  return resolveProviderWorkspaceSnapshot(provider, cwd)?.skills ?? provider.skills;
}

/** A skill a sent message can name. Only the name is known until the thread's folder is scanned. */
export type ProviderMentionSkill = Pick<ServerProviderSkill, "name"> &
  Partial<Pick<ServerProviderSkill, "displayName" | "description" | "shortDescription" | "path">>;

/**
 * The skills sent messages show as chips. A provider that lists skills per folder has none before
 * the folder's scan answers, so the names kept from its last scan stand in until then. Never offer
 * these as commands: the folder's own skills and overrides are not known yet.
 */
export function resolveProviderMentionSkillsForCwd(
  provider: ServerProvider,
  cwd: string | null | undefined,
  retained: ReadonlyArray<RetainedSkillMentions>,
): ReadonlyArray<ProviderMentionSkill> {
  const snapshot = resolveProviderWorkspaceSnapshot(provider, cwd);
  if (snapshot !== undefined) return snapshot.skills;
  if (provider.skills.length > 0) return provider.skills;
  return (
    retained.find((entry) => entry.instanceId === provider.instanceId)?.skills ?? provider.skills
  );
}

export function resolveProviderSlashCommandsForCwd(
  provider: ServerProvider,
  cwd: string | null | undefined,
): ServerProvider["slashCommands"] {
  return resolveProviderWorkspaceSnapshot(provider, cwd)?.slashCommands ?? provider.slashCommands;
}

/** A project's own provider config can add models that only its workspace snapshot lists. */
function resolveProviderModelsForCwd(
  provider: ServerProvider,
  cwd: string | null | undefined,
): ServerProvider["models"] {
  return resolveProviderWorkspaceSnapshot(provider, cwd)?.models ?? provider.models;
}

/** Providers keep their identity unless the cwd has its own catalog. */
export function resolveProvidersForCwd<P extends ServerProvider>(
  providers: ReadonlyArray<P>,
  cwd: string | null | undefined,
): ReadonlyArray<P> {
  const resolved = providers.map((provider) => {
    const models = resolveProviderModelsForCwd(provider, cwd);
    return models === provider.models ? provider : { ...provider, models };
  });
  return resolved.every((provider, index) => provider === providers[index]) ? providers : resolved;
}

const WORKSPACE_SNAPSHOT_RETRY_COOLDOWN_MS = 10_000;
// A cwd that never scans, such as a deleted worktree, would otherwise retry forever.
const WORKSPACE_SNAPSHOT_MAX_ATTEMPTS = 3;

export interface ProviderWorkspaceSnapshotRefreshState {
  /**
   * When the last scan was requested. A request inside the TTL (the retry
   * cooldown for a fallback snapshot) is not repeated, so a client clock
   * ahead of the server's cannot loop rescans.
   */
  readonly requestedAt: number | null;
  /** A failed scan is not retried before this time. */
  readonly retryNotBefore: number | null;
  /** Failed scans within the current request TTL. */
  readonly failedAttempts: number;
  readonly hadSnapshot: boolean;
  /** The server published a partial snapshot and is still discovering. */
  readonly snapshotPending: boolean;
}

const initialProviderWorkspaceSnapshotRefreshState: ProviderWorkspaceSnapshotRefreshState = {
  requestedAt: null,
  retryNotBefore: null,
  failedAttempts: 0,
  hadSnapshot: false,
  snapshotPending: false,
};

/**
 * Decides whether a composer looking at `cwd` should ask the server to rescan
 * the provider's workspace, and when to look again if a retry is due while the
 * server still reports the scan as pending.
 */
function planProviderWorkspaceSnapshotRefresh(
  previous: ProviderWorkspaceSnapshotRefreshState,
  provider: ServerProvider | null | undefined,
  cwd: string,
  now: number,
): {
  readonly state: ProviderWorkspaceSnapshotRefreshState;
  readonly refresh: boolean;
  readonly recheckAt: number | null;
} {
  const hasSnapshot = hasCompleteProviderWorkspaceSnapshot(provider, cwd);
  const snapshot = provider && resolveProviderWorkspaceSnapshot(provider, cwd);
  const pending = Boolean(snapshot && isProviderWorkspaceSnapshotPending(snapshot));
  // Losing a snapshot (the server dropped it) lifts both the TTL and the retry
  // cooldown so the scan happens at once.
  const lost = previous.hadSnapshot && !hasSnapshot;
  const requestedAt = lost ? null : previous.requestedAt;
  const retryNotBefore =
    lost || (previous.retryNotBefore !== null && now >= previous.retryNotBefore)
      ? null
      : previous.retryNotBefore;
  const state = {
    requestedAt,
    retryNotBefore,
    failedAttempts:
      lost || (requestedAt !== null && now - requestedAt >= PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS)
        ? 0
        : previous.failedAttempts,
    hadSnapshot: hasSnapshot,
    snapshotPending: pending,
  };
  // A fallback snapshot lists another directory's skills because this cwd's folder was missing.
  // Nothing announces the folder's return, so the next checks ask again; the server answers
  // from its cached scan while the folder is still gone.
  const fallback =
    snapshot?.fallbackCwd !== undefined && state.failedAttempts < WORKSPACE_SNAPSHOT_MAX_ATTEMPTS;
  const refresh =
    (requestedAt === null ||
      now - requestedAt >=
        (fallback ? WORKSPACE_SNAPSHOT_RETRY_COOLDOWN_MS : PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS)) &&
    (fallback || !hasCurrentProviderWorkspaceSnapshot(provider, cwd, now)) &&
    retryNotBefore === null;
  if (refresh) {
    return { state: { ...state, requestedAt: now }, refresh: true, recheckAt: null };
  }
  return { state, refresh: false, recheckAt: pending ? retryNotBefore : null };
}

/**
 * A scan that failed, or finished without a complete snapshot, cools down
 * before retrying. After the last attempt the request marker stays, so only
 * the TTL (or a snapshot loss) lets the next scan through.
 */
function failProviderWorkspaceSnapshotRefresh(
  state: ProviderWorkspaceSnapshotRefreshState,
  requestedAt: number,
  now: number,
  cooldownMs = WORKSPACE_SNAPSHOT_RETRY_COOLDOWN_MS,
): ProviderWorkspaceSnapshotRefreshState {
  // A newer request, or a snapshot loss, already superseded this one.
  if (state.requestedAt !== requestedAt) return state;
  const failedAttempts = state.failedAttempts + 1;
  if (failedAttempts >= WORKSPACE_SNAPSHOT_MAX_ATTEMPTS) return { ...state, failedAttempts };
  return {
    ...state,
    requestedAt: null,
    retryNotBefore: cooldownMs === 0 ? null : now + cooldownMs,
    failedAttempts,
  };
}

/**
 * A scan is in flight, or the server is still discovering, for a cwd without a
 * complete snapshot, so its skills and commands may still arrive. A failed scan
 * clears `requestedAt`, and exhausted attempts end it, so this cannot stay true
 * for a scan that will not finish.
 */
export function isProviderWorkspaceSnapshotScanning(
  state: ProviderWorkspaceSnapshotRefreshState | undefined,
): boolean {
  return (
    state !== undefined &&
    (state.requestedAt !== null || state.snapshotPending) &&
    !state.hadSnapshot &&
    state.failedAttempts < WORKSPACE_SNAPSHOT_MAX_ATTEMPTS
  );
}

type WorkspaceSnapshotStatus = "absent" | "pending" | "complete";

function resolveWorkspaceSnapshotStatus(
  provider: ServerProvider | undefined,
  cwd: string,
): WorkspaceSnapshotStatus {
  const snapshot = provider && resolveProviderWorkspaceSnapshot(provider, cwd);
  if (!snapshot) return "absent";
  return isProviderWorkspaceSnapshotPending(snapshot) ? "pending" : "complete";
}

interface ProviderWorkspaceSnapshotRefreshTarget {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly cwd: string;
}

/**
 * Keeps one environment/provider/cwd workspace snapshot fresh while mounted:
 * reading scans when it is missing or stale, and refreshing re-checks (the
 * composer does as the user types). It owns the retry timer, so the timer dies
 * with the last subscriber.
 */
export function createProviderWorkspaceSnapshotRefreshAtomFamily(input: {
  readonly providers: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<ServerProvider> | null>;
  readonly refreshProviders: AtomCommand<
    {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly instanceId: ProviderInstanceId; readonly cwd: string };
    },
    { readonly providers: ReadonlyArray<ServerProvider> },
    unknown
  >;
}) {
  // Plain-object keys compare structurally (Effect `Equal`/`Hash`).
  const family = Atom.family((target: ProviderWorkspaceSnapshotRefreshTarget) => {
    const { environmentId, instanceId, cwd } = target;
    const key = `${environmentId}:${instanceId}:${cwd}`;
    const findProvider = (providers: ReadonlyArray<ServerProvider> | null) =>
      providers?.find((provider) => provider.instanceId === instanceId);
    const statusAtom = Atom.make((get) =>
      resolveWorkspaceSnapshotStatus(findProvider(get(input.providers(environmentId))), cwd),
    ).pipe(Atom.withLabel(`provider-workspace-snapshot-status:${key}`));
    type Update = (
      state: ProviderWorkspaceSnapshotRefreshState,
    ) => ProviderWorkspaceSnapshotRefreshState;
    const refreshAtom: Atom.Writable<ProviderWorkspaceSnapshotRefreshState, Update> = Atom.writable(
      (get): ProviderWorkspaceSnapshotRefreshState => {
        get(statusAtom);
        // `once`: unrelated provider updates must not trigger a check.
        const provider = findProvider(get.once(input.providers(environmentId)));
        // oxlint-disable-next-line effecttsgo/global-date -- atom read functions are synchronous, so the refresh plan reads the wall clock directly
        const now = Date.now();
        const previous = get.self<ProviderWorkspaceSnapshotRefreshState>();
        const plan = planProviderWorkspaceSnapshotRefresh(
          previous._tag === "Some" ? previous.value : initialProviderWorkspaceSnapshotRefreshState,
          provider,
          cwd,
          now,
        );
        if (plan.recheckAt !== null) {
          get.addFinalizer(deadlineStore(plan.recheckAt).subscribe(() => get.refreshSelf()));
        }
        if (!plan.refresh) return plan.state;
        const registry = get.registry;
        // Outlives this build on purpose: a rebuild must not drop the retry.
        // Once nothing subscribes, the retry state dies with the node; writing
        // would recreate and rebuild it, which scans again with no subscriber.
        const retry = (cooldownMs?: number) => {
          const node = registry.getNodes().get(refreshAtom);
          if (node === undefined || node.canBeRemoved) return;
          registry.set(refreshAtom, (state) =>
            // oxlint-disable-next-line effecttsgo/global-date -- the retry callback runs outside Effect and stamps when the failure happened
            failProviderWorkspaceSnapshotRefresh(state, now, Date.now(), cooldownMs),
          );
        };
        const retryLater = () => retry();
        void runAtomCommand(
          registry,
          input.refreshProviders,
          { environmentId, input: { instanceId, cwd } },
          { reportFailure: false },
        ).then((result) => {
          const refreshedProvider =
            result._tag === "Success" ? findProvider(result.value.providers) : undefined;
          const snapshot =
            refreshedProvider && resolveProviderWorkspaceSnapshot(refreshedProvider, cwd);
          // A new server timestamp proves progress even when the client clock is ahead.
          // oxlint-disable-next-line effecttsgo/global-date
          const completedAt = Date.now();
          const refreshed =
            hasCompleteProviderWorkspaceSnapshot(refreshedProvider, cwd) &&
            (hasCurrentProviderWorkspaceSnapshot(refreshedProvider, cwd, completedAt) ||
              snapshot?.checkedAt !==
                (provider && resolveProviderWorkspaceSnapshot(provider, cwd))?.checkedAt);
          if (!refreshed) return retryLater();
          // A reply is dropped when the provider changed while it was in flight, such as a
          // SessionStart rescan; ask again at once for the snapshot that change produced.
          const held = findProvider(registry.get(input.providers(environmentId)));
          if (!hasCompleteProviderWorkspaceSnapshot(held, cwd)) retry(0);
        }, retryLater);
        return plan.state;
      },
      (ctx, update: Update) => {
        ctx.setSelf(update(ctx.get(refreshAtom)));
        ctx.refreshSelf();
      },
    ).pipe(Atom.withLabel(`provider-workspace-snapshot-refresh:${key}`));
    return refreshAtom;
  });
  return (
    target: ProviderWorkspaceSnapshotRefreshTarget,
  ): Atom.Atom<ProviderWorkspaceSnapshotRefreshState> =>
    family({ environmentId: target.environmentId, instanceId: target.instanceId, cwd: target.cwd });
}
