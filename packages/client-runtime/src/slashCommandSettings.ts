import {
  type AuthSessionState,
  AuthSettingsWriteScope,
  sessionGrantsScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MoorageSkillsList } from "@t3tools/contracts/moorageSkills";
import type { ServerConfig, ServerProvider, ServerProviderSkill } from "@t3tools/contracts/server";
import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";
import { obeysDisabledSkills } from "@t3tools/shared/moorageSkillList";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { type M, msg } from "gt-i18n";

import type {
  EnvironmentPresentation,
  EnvironmentServerConfig,
} from "./connection/presentation.ts";
import { DELEGATE_DESCRIPTION } from "./moorageDelegationText.ts";
import { getProviderClient } from "./providerClients.ts";
import {
  getProviderSkillsForSlashMenu,
  getProviderSlashCommandsForSlashMenu,
  isProviderSkillUserInvocable,
  mergeMoorageSkillsIntoProviderSkills,
  providerSkillSearchText,
  resolveProviderSkillSourceKind,
  slashMenuCommandKey,
} from "./moorageProviderSkills.ts";
import { type ScopedSwitch, scopedSwitch, type SwitchTarget } from "./scopedSwitch.ts";
import { settingSwitchTargets } from "./settingSwitch.ts";
import { resolveProviderInstanceDisplayName } from "./state/providerInstanceDisplay.ts";
import type { AtomCommandResult } from "./state/runtime.ts";

/** An environment whose agents have a skill, and every name they list it by there. */
export interface AgentSkillEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly key: string;
  readonly names: ReadonlyArray<string>;
  /** All the skills turned off for agents there. */
  readonly disabledSkills: ReadonlyArray<string>;
}

export interface SlashCommandRow {
  readonly key: string;
  readonly name: string;
  /** The name as the `/` menu shows it; skills go by their display name there. */
  readonly label: string;
  readonly description: string | undefined;
  readonly providers: ReadonlyArray<string>;
  /** False for a skill only agents can start, which no menu lists. */
  readonly inMenu: boolean;
  /**
   * Whether agents can use it, on each connected environment with agents that obey the switch. Empty
   * for a command no agent starts, and for a managed skill, which the Skills page turns on and off.
   */
  readonly agents: ReadonlyArray<SwitchTarget<AgentSkillEnvironment>>;
  /** The agents that go on using it. */
  readonly unaffected: ReadonlyArray<string>;
}

export interface SlashCommandEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly providers: ReadonlyArray<ServerProvider>;
  /** Null while it is not connected, when nothing can be changed there. */
  readonly serverConfig: EnvironmentServerConfig | null;
  readonly canWrite: boolean;
}

export interface SlashCommandCatalog {
  readonly environments: ReadonlyArray<SlashCommandEnvironment>;
  /** The skills a server keeps for its threads, which the menus add to every provider's own. */
  readonly managedSkills: MoorageSkillsList["skills"];
}

export interface SlashCommandRows {
  /** T3 Code's own commands. */
  readonly own: ReadonlyArray<SlashCommandRow>;
  readonly commands: ReadonlyArray<SlashCommandRow>;
  readonly skills: ReadonlyArray<SlashCommandRow>;
}

interface MergedRow extends Omit<SlashCommandRow, "agents" | "unaffected"> {
  readonly providers: string[];
  readonly skillProviders: Set<string>;
  label: string;
  description: string | undefined;
  inMenu: boolean;
}

/** Who has a skill of their own by one name. */
interface SkillOwners {
  readonly names: Map<EnvironmentId, Set<string>>;
  readonly unaffected: Set<string>;
}

/** `filterSlashMenuItems` takes only these, so a command an app adds fails the type check until it is here. */
const OWN_COMMANDS = [
  { name: "model", description: msg("Switch response model for this thread") },
  { name: "delegate", description: DELEGATE_DESCRIPTION },
  { name: "secret", description: msg("Add a key or password, kept out of chat") },
  { name: "side", description: msg("Ask a side question in a new side chat") },
  { name: "btw", description: msg("Same as /side") },
  { name: "fork", description: msg("Fork from the last response") },
  { name: "clear", description: msg("Start a fresh session; earlier messages stay visible") },
  { name: "captain", description: msg("Make this thread a captain that runs other threads") },
  { name: "usage-limits", description: msg("Show the current provider's usage limits") },
  { name: "wrapped", description: msg("Open your T3 Code Wrapped 2026") },
] as const;
export type OwnSlashCommand = (typeof OWN_COMMANDS)[number]["name"];
const OWN_COMMAND_KEYS: ReadonlySet<string> = new Set(
  OWN_COMMANDS.map((command) => slashMenuCommandKey(command.name)),
);

function emptyRow(key: string, name: string, inMenu = true): MergedRow {
  return {
    key,
    name,
    label: `/${name}`,
    description: undefined,
    providers: [],
    skillProviders: new Set(),
    inMenu,
  };
}

/**
 * A provider lists a skill as a plain command until its folder is scanned, so one sighting as a
 * skill settles it for that provider. Another provider's real command keeps the row a command.
 */
function isSkillEverywhere(row: MergedRow & Pick<SlashCommandRow, "agents">): boolean {
  return (
    (row.providers.length > 0 || row.agents.length > 0) &&
    row.providers.every((label) => row.skillProviders.has(label))
  );
}

/** The skill's switch on one environment. Claude turns a synced skill off by either of its names. */
function agentSkillTargets(
  { environmentId, label, serverConfig, canWrite }: SlashCommandEnvironment,
  key: string,
  names: ReadonlyArray<string>,
  resolve: M,
): ReadonlyArray<SwitchTarget<AgentSkillEnvironment>> {
  if (serverConfig === null) return [];
  const { settings } = serverConfig;
  return settingSwitchTargets(
    [{ environment: { environmentId, label, serverConfig }, projectId: null, settings }],
    ["disabledSkills"],
    ({ disabledSkills }) => disabledSkills.every((name) => slashMenuCommandKey(name) !== key),
    { checkouts: null, canWrite: () => canWrite },
    resolve,
  ).map((target) => ({
    ...target,
    environment: {
      environmentId,
      label,
      key,
      names,
      disabledSkills: settings.disabledSkills,
    },
  }));
}

function providerLabel(provider: ServerProvider): string {
  const client = provider.driver === "acpRegistry" ? undefined : getProviderClient(provider.driver);
  return client?.label ?? resolveProviderInstanceDisplayName(provider);
}

/**
 * One row per name across accounts and folders. A changed name, or a skill that is turned off for
 * agents, keeps its row while no provider reports it, such as a project's own before its folder is
 * scanned, so every choice can be undone.
 */
export function buildSlashCommandRows(
  { environments, managedSkills }: SlashCommandCatalog,
  overrides: Readonly<Record<string, boolean>>,
  resolve: M,
): SlashCommandRows {
  const rows = new Map<string, MergedRow>();
  const owners = new Map<string, SkillOwners>();
  const ownersOf = (key: string) => {
    const known = owners.get(key) ?? { names: new Map(), unaffected: new Set<string>() };
    owners.set(key, known);
    return known;
  };
  const addOwner = (environmentId: EnvironmentId, name: string) => {
    const { names } = ownersOf(slashMenuCommandKey(name));
    names.set(environmentId, (names.get(environmentId) ?? new Set()).add(name));
  };
  const managed = {
    skills: managedSkills.map((skill) => ({
      ...skill,
      mode: "listed" as const,
      effectiveRev: skill.headRev,
    })),
  };

  for (const { environmentId, provider } of environments.flatMap(({ environmentId, providers }) =>
    providers.map((provider) => ({ environmentId, provider })),
  )) {
    if (!provider.enabled) continue;
    const label = providerLabel(provider);
    const add = (
      name: string,
      description: string | undefined,
      skill?: ServerProviderSkill,
      inMenu = true,
    ) => {
      const key = slashMenuCommandKey(name);
      if (OWN_COMMAND_KEYS.has(key)) return;
      const row = rows.get(key) ?? emptyRow(key, name, inMenu);
      rows.set(key, row);
      row.inMenu ||= inMenu;
      row.description ??= description;
      if (skill) {
        row.skillProviders.add(label);
        row.label = `/skill:${formatProviderSkillDisplayName(skill)}`;
      }
      if (!row.providers.includes(label)) row.providers.push(label);
    };
    for (const catalog of [provider, ...(provider.workspaceSnapshots ?? [])]) {
      const skills = mergeMoorageSkillsIntoProviderSkills(catalog.skills, managed);
      const commands = getProviderSlashCommandsForSlashMenu(
        catalog.slashCommands,
        skills,
        provider.driver,
      );
      const commandKeys = new Set(commands.map((command) => slashMenuCommandKey(command.name)));
      for (const command of commands) {
        add(command.name, command.description ?? command.input?.hint);
        if (command.agentSkill && obeysDisabledSkills(provider.driver)) {
          addOwner(environmentId, command.name);
        }
      }
      for (const skill of getProviderSkillsForSlashMenu(skills, true)) {
        if (commandKeys.has(slashMenuCommandKey(skill.name))) continue;
        add(skill.name, skill.shortDescription ?? skill.description, skill);
      }
      for (const skill of skills) {
        if (!skill.enabled || resolveProviderSkillSourceKind(skill) === "moorage") continue;
        if (!obeysDisabledSkills(provider.driver)) {
          ownersOf(slashMenuCommandKey(skill.name)).unaffected.add(label);
          continue;
        }
        addOwner(environmentId, skill.name);
        if (!isProviderSkillUserInvocable(skill)) {
          add(skill.name, skill.shortDescription ?? skill.description, skill, false);
        }
      }
    }
  }

  for (const { environmentId, serverConfig } of environments) {
    for (const name of serverConfig?.settings.disabledSkills ?? []) {
      const key = slashMenuCommandKey(name);
      if (owners.get(key)?.names.has(environmentId)) continue;
      addOwner(environmentId, name);
      if (!rows.has(key) && !OWN_COMMAND_KEYS.has(key)) {
        rows.set(key, { ...emptyRow(key, name), label: `/skill:${name}` });
      }
    }
  }
  for (const key of Object.keys(overrides)) {
    if (!OWN_COMMAND_KEYS.has(key) && !rows.has(key)) rows.set(key, emptyRow(key, key));
  }

  const sorted = [...rows.values()]
    .sort((left, right) => left.key.localeCompare(right.key))
    .map((row) => {
      const owned = owners.get(row.key);
      return {
        ...row,
        agents: environments.flatMap((environment) => {
          const names = owned?.names.get(environment.environmentId);
          return names === undefined
            ? []
            : agentSkillTargets(environment, row.key, [...names], resolve);
        }),
        unaffected: [...(owned?.unaffected ?? [])],
      };
    });
  return {
    own: OWN_COMMANDS.map(({ name, description }) => ({
      key: slashMenuCommandKey(name),
      name,
      label: `/${name}`,
      description: resolve(description),
      providers: [],
      inMenu: true,
      agents: [],
      unaffected: [],
    })),
    commands: sorted.filter((row) => !isSkillEverywhere(row)),
    skills: sorted.filter(isSkillEverywhere),
  };
}

export function filterSlashCommandRows(
  rows: ReadonlyArray<SlashCommandRow>,
  query: string,
): ReadonlyArray<SlashCommandRow> {
  const text = providerSkillSearchText(query.trim()).replace(/^\//u, "");
  if (!text) return rows;
  return rows.filter((row) =>
    [row.name, row.label, row.description, ...row.providers].some((value) =>
      providerSkillSearchText(value).includes(text),
    ),
  );
}

/** The name to type when the label differs from it, then who offers the command. */
export function slashCommandRowSource(row: SlashCommandRow): string {
  return [
    ...(row.label === `/${row.name}` ? [] : [`/${row.name}`]),
    ...(row.providers.length > 0 ? [row.providers.join(", ")] : []),
  ].join(" · ");
}

export const AGENT_SKILLS_TITLE = msg("Agents can use this");
export const AGENT_SKILLS_DESCRIPTION = msg(
  "Agents can start a skill by themselves. One you turn off for agents also leaves the / and $ menus, on every connected environment that has it. Skills from Moorage are turned on and off on the Skills page.",
);

export interface AgentSkillSwitch extends ScopedSwitch<AgentSkillEnvironment> {
  /** Turning it off leaves no agent with the skill, so the menus then have nothing to list. */
  readonly turnsOff: boolean;
  /** It is off that way now. */
  readonly offEverywhere: boolean;
}

/** The "Agents can use this" switch of a row, or null for one without a skill it could turn off. */
export function agentSkillSwitch(row: SlashCommandRow, resolve: M): AgentSkillSwitch | null {
  if (row.agents.length === 0) return null;
  const state = scopedSwitch(row.agents, resolve);
  const allOff = row.agents.every(({ on }) => !on);
  const turnsOff =
    row.unaffected.length === 0 &&
    row.agents.every(({ on, blocked }) => !on || blocked.off === null);
  return {
    ...state,
    note:
      state.note ??
      (allOff && row.unaffected.length > 0
        ? resolve(msg`${{ agents: row.unaffected.join(", ") }} can still use it`)
        : null),
    turnsOff,
    offEverywhere: allOff && turnsOff,
  };
}

interface DisabledSkillsWrite {
  /** What the settings showed when it was made. */
  readonly seen: ReadonlyArray<string>;
  readonly next: ReadonlyArray<string>;
  settled: boolean;
}
const lastDisabledSkillsWrites = new Map<EnvironmentId, DisabledSkillsWrite>();

/**
 * Saves one skill's switch on an environment. Settings arrays are replaced whole, and the settings
 * stream can lag even a finished write. So a change builds on this client's previous one until the
 * settings show another list, which settings patches keep as the same array while it is unchanged.
 */
export async function writeAgentSkill<E>(
  { environmentId, key, names, disabledSkills }: AgentSkillEnvironment,
  on: boolean,
  write: (disabledSkills: ReadonlyArray<string>) => Promise<AtomCommandResult<unknown, E>>,
): Promise<AtomCommandResult<unknown, E>> {
  const last = lastDisabledSkillsWrites.get(environmentId);
  const base = last && (!last.settled || last.seen === disabledSkills) ? last.next : disabledSkills;
  const others = base.filter((name) => slashMenuCommandKey(name) !== key);
  const made: DisabledSkillsWrite = {
    seen: disabledSkills,
    next: on ? others : [...others, ...names],
    settled: false,
  };
  lastDisabledSkillsWrites.set(environmentId, made);
  let saved = false;
  try {
    const result = await write(made.next);
    saved = result._tag === "Success";
    return result;
  } finally {
    made.settled = true;
    // What was not saved must not come along with a later change.
    if (!saved && lastDisabledSkillsWrites.get(environmentId) === made) {
      if (last) lastDisabledSkillsWrites.set(environmentId, last);
      else lastDisabledSkillsWrites.delete(environmentId);
    }
  }
}

interface EnvironmentTarget {
  readonly environmentId: EnvironmentId;
  readonly input: Record<string, never>;
}

const NO_MANAGED_SKILLS: Pick<MoorageSkillsList, "skills"> = { skills: [] };

/**
 * Full command and skill lists across environments. One that has not answered, such as an offline
 * machine, falls back to the names its config holds; `isPending` clears at the first answer.
 */
export function createSlashCommandCatalogAtom<E, SkillsError>(input: {
  readonly catalogValueAtom: Atom.Atom<{ readonly entries: ReadonlyMap<EnvironmentId, unknown> }>;
  readonly configValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
  readonly providerCatalogs: (
    target: EnvironmentTarget,
  ) => Atom.Atom<AsyncResult.AsyncResult<ReadonlyArray<ServerProvider>, E>>;
  readonly managedSkills: (
    target: EnvironmentTarget,
  ) => Atom.Atom<AsyncResult.AsyncResult<MoorageSkillsList, SkillsError>>;
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly sessionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
}) {
  const keepsSkillsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) =>
        get(input.configValueAtom(environmentId))?.environment.capabilities.moorageSkills === true,
    ).pipe(Atom.withLabel(`slash-command-catalog:keeps-skills:${environmentId}`)),
  );
  return Atom.make((get): SlashCommandCatalog & { readonly isPending: boolean } => {
    const catalogs = [...get(input.catalogValueAtom).entries.keys()].map((environmentId) => ({
      environmentId,
      result: get(input.providerCatalogs({ environmentId, input: {} })),
    }));
    return {
      isPending:
        catalogs.length > 0 && catalogs.every(({ result }) => AsyncResult.isInitial(result)),
      environments: catalogs.map(({ environmentId, result }) => {
        const presentation = get(input.presentationsAtom).get(environmentId);
        const online = presentation?.connection.phase === "connected";
        const sessionState = online ? get(input.sessionStateAtom(environmentId)) : null;
        const session =
          sessionState === null || sessionState._tag === "Failure"
            ? null
            : AsyncResult.getOrElse(sessionState, () => null);
        return {
          environmentId,
          label: presentation?.entry.target.label ?? environmentId,
          providers: AsyncResult.getOrElse(
            result,
            () => get(input.configValueAtom(environmentId))?.providers ?? [],
          ),
          serverConfig: online ? presentation.serverConfig : null,
          canWrite: session !== null && sessionGrantsScope(session, AuthSettingsWriteScope),
        };
      }),
      managedSkills: catalogs.flatMap(({ environmentId }) =>
        get(keepsSkillsAtom(environmentId))
          ? AsyncResult.getOrElse(
              get(input.managedSkills({ environmentId, input: {} })),
              () => NO_MANAGED_SKILLS,
            ).skills
          : [],
      ),
    };
  }).pipe(Atom.withLabel("slash-command-catalog"));
}
