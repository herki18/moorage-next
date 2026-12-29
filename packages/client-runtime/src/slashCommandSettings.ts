import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MoorageSkillsList } from "@t3tools/contracts/moorageSkills";
import type { ServerConfig, ServerProvider, ServerProviderSkill } from "@t3tools/contracts/server";
import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { type M, msg } from "gt-i18n";

import { DELEGATE_DESCRIPTION } from "./moorageDelegationText.ts";
import { getProviderClient } from "./providerClients.ts";
import {
  getProviderSkillsForSlashMenu,
  getProviderSlashCommandsForSlashMenu,
  mergeMoorageSkillsIntoProviderSkills,
  providerSkillSearchText,
  slashMenuCommandKey,
} from "./moorageProviderSkills.ts";
import { resolveProviderInstanceDisplayName } from "./state/providerInstanceDisplay.ts";

export interface SlashCommandRow {
  readonly key: string;
  readonly name: string;
  /** The name as the `/` menu shows it; skills go by their display name there. */
  readonly label: string;
  readonly description: string | undefined;
  readonly providers: ReadonlyArray<string>;
}

export interface SlashCommandCatalog {
  readonly providers: ReadonlyArray<ServerProvider>;
  /** The skills a server keeps for its threads, which the menus add to every provider's own. */
  readonly managedSkills: MoorageSkillsList["skills"];
}

export interface SlashCommandRows {
  /** T3 Code's own commands. */
  readonly own: ReadonlyArray<SlashCommandRow>;
  readonly commands: ReadonlyArray<SlashCommandRow>;
  readonly skills: ReadonlyArray<SlashCommandRow>;
}

interface MergedRow extends SlashCommandRow {
  readonly providers: string[];
  readonly skillProviders: Set<string>;
  label: string;
  description: string | undefined;
}

const OWN_COMMANDS = [
  { name: "model", description: msg("Switch response model for this thread") },
  { name: "delegate", description: DELEGATE_DESCRIPTION },
  { name: "secret", description: msg("Add a key or password, kept out of chat") },
  { name: "side", description: msg("Ask a side question in a new side chat") },
  { name: "btw", description: msg("Same as /side") },
  { name: "fork", description: msg("Fork from the last response") },
  { name: "clear", description: msg("Start a fresh session; earlier messages stay visible") },
  { name: "usage-limits", description: msg("Show the current provider's usage limits") },
];
const OWN_COMMAND_KEYS: ReadonlySet<string> = new Set(
  OWN_COMMANDS.map((command) => slashMenuCommandKey(command.name)),
);

function emptyRow(key: string, name: string): MergedRow {
  return {
    key,
    name,
    label: `/${name}`,
    description: undefined,
    providers: [],
    skillProviders: new Set(),
  };
}

/**
 * A provider lists a skill as a plain command until its folder is scanned, so one sighting as a
 * skill settles it for that provider. Another provider's real command keeps the row a command.
 */
function isSkillEverywhere(row: MergedRow): boolean {
  return row.providers.length > 0 && row.providers.every((label) => row.skillProviders.has(label));
}

function providerLabel(provider: ServerProvider): string {
  const client = provider.driver === "acpRegistry" ? undefined : getProviderClient(provider.driver);
  return client?.label ?? resolveProviderInstanceDisplayName(provider);
}

/**
 * One row per name across accounts and folders. A changed name keeps its row while no provider
 * reports it, such as a project's own command before its folder is scanned, so every choice can
 * be undone.
 */
export function buildSlashCommandRows(
  { providers, managedSkills }: SlashCommandCatalog,
  overrides: Readonly<Record<string, boolean>>,
  resolve: M,
): SlashCommandRows {
  const rows = new Map<string, MergedRow>();
  const managed = {
    skills: managedSkills.map((skill) => ({
      ...skill,
      mode: "listed" as const,
      effectiveRev: skill.headRev,
    })),
  };

  for (const provider of providers) {
    if (!provider.enabled) continue;
    const label = providerLabel(provider);
    const add = (name: string, description: string | undefined, skill?: ServerProviderSkill) => {
      const key = slashMenuCommandKey(name);
      if (OWN_COMMAND_KEYS.has(key)) return;
      const row = rows.get(key) ?? emptyRow(key, name);
      rows.set(key, row);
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
      }
      for (const skill of getProviderSkillsForSlashMenu(skills, true)) {
        if (commandKeys.has(slashMenuCommandKey(skill.name))) continue;
        add(skill.name, skill.shortDescription ?? skill.description, skill);
      }
    }
  }

  for (const key of Object.keys(overrides)) {
    if (!OWN_COMMAND_KEYS.has(key) && !rows.has(key)) rows.set(key, emptyRow(key, key));
  }

  const sorted = [...rows.values()].sort((left, right) => left.key.localeCompare(right.key));
  return {
    own: OWN_COMMANDS.map(({ name, description }) => ({
      key: slashMenuCommandKey(name),
      name,
      label: `/${name}`,
      description: resolve(description),
      providers: [],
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
      providers: catalogs.flatMap(({ environmentId, result }) =>
        AsyncResult.getOrElse(
          result,
          () => get(input.configValueAtom(environmentId))?.providers ?? [],
        ),
      ),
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
