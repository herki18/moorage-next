import { useAtomValue } from "@effect/atom-react";
import { formatDelegation } from "@t3tools/client-runtime/moorage-delegation";
import {
  DELEGATE_DESCRIPTION,
  DELEGATE_NO_MATCH,
  type DelegateChoice,
} from "@t3tools/client-runtime/moorage-delegation-text";
import {
  filterSlashMenuItems,
  resolveProviderSkillSourceKind,
} from "@t3tools/client-runtime/providerSkills";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  ServerProvider,
  ServerProviderSkill,
  ServerProviderSlashCommand,
} from "@t3tools/contracts/server";
import type { ComposerTrigger } from "@t3tools/shared/composerTrigger";
import { foldSearchText } from "@t3tools/shared/path";
import { Text, View } from "nitro-ui-renderer";

import type { ModelOption } from "../features/modelPicker/modelOptions.ts";
import { useMessages } from "../i18n/messages.ts";
import { preferencesAtom } from "../state/preferences.ts";
import { useTheme } from "../ui/theme.ts";
import { rememberDelegation, useDelegateChoices } from "./useDelegateChoices.ts";

/** A row of ours in the composer's menu: one of OWN_COMMANDS, or who can do what `/delegate` asks. */
export interface MoorageMenuItem {
  readonly id: string;
  readonly type: "moorage";
  readonly label: string;
  /** Empty for a choice, which draws its own text. */
  readonly description: string;
  /** What choosing it puts in the draft. */
  readonly replacement: string;
  readonly choice?: DelegateChoice;
}

/** Like T3 Code's `/model`, these work anywhere in a message. */
const OWN_COMMANDS = [{ name: "delegate", description: DELEGATE_DESCRIPTION }] as const;

interface MenuItem {
  readonly type: string;
  readonly label: string;
  readonly skill?: ServerProviderSkill;
}

/** T3 Code opens usage limits with its command `usage`; people type the name the provider lists. */
export const usageLimitsItem = ({ name, description }: ServerProviderSlashCommand) => ({
  id: `cmd:${name}`,
  type: "command" as const,
  command: "usage" as const,
  label: `/${name}`,
  description: description ?? "",
});

/**
 * The menu's rows with ours among them: `/` also offers our commands and leaves out what the person
 * turned off, and `/delegate` lists who can do the work. `notice` stands in for an empty list.
 */
export function useMoorageMenu<Item extends MenuItem>(
  found: ReadonlyArray<Item>,
  props: {
    readonly trigger: ComposerTrigger;
    readonly threadRef: ScopedThreadRef;
    readonly provider: ServerProvider | null;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly options: ReadonlyArray<ModelOption>;
  },
): { readonly results: Array<Item | MoorageMenuItem>; readonly notice: string | null } {
  const m = useMessages();
  const { trigger } = props;
  const shown = useAtomValue(preferencesAtom, (preferences) => preferences.slashMenuCommands);
  const choices = useDelegateChoices({
    trigger,
    environmentId: props.threadRef.environmentId,
    own: props.provider?.instanceId ?? null,
    providers: props.providers,
    options: props.options,
  });
  if (choices !== null) {
    return {
      results: choices.map((choice) => ({
        id: choice.id,
        type: "moorage",
        label: choice.label,
        description: "",
        replacement: `${formatDelegation(choice.delegation)} `,
        choice,
      })),
      notice: choices.length === 0 ? m(DELEGATE_NO_MATCH) : null,
    };
  }
  if (trigger.kind !== "slash-command") return { results: [...found], notice: null };
  const query = foldSearchText(trigger.query);
  const own = OWN_COMMANDS.filter(({ name }) => name.includes(query)).map(
    ({ name, description }): MoorageMenuItem => ({
      id: `cmd:${name}`,
      type: "moorage",
      label: `/${name}`,
      description: m(description),
      replacement: `/${name} `,
    }),
  );
  const first = found[0]?.type === "model-picker" ? 1 : 0;
  const rows = [...found.slice(0, first), ...own, ...found.slice(first)].map((item) => ({
    item,
    ...("skill" in item && item.skill ? { skill: item.skill } : { command: item.label.slice(1) }),
  }));
  return {
    results: filterSlashMenuItems(rows, shown, trigger.query).map(({ item }) => item),
    notice: null,
  };
}

/** Puts a delegation the person chose first the next time. */
export function rememberMoorageItem(
  { environmentId }: ScopedThreadRef,
  item: { readonly type: string; readonly choice?: DelegateChoice },
) {
  if (item.choice) rememberDelegation(environmentId, item.choice.delegation);
}

/** The product's name, so not translated. */
const MANAGED_BADGE = "Moorage";

export function ManagedSkillBadge({ skill }: { readonly skill: ServerProviderSkill }) {
  const theme = useTheme();
  if (resolveProviderSkillSourceKind(skill) !== "moorage") return null;
  return (
    <View
      style={{ background: theme.subtle, cornerRadius: 9 }}
      layout={{
        flexShrink: 0,
        paddingLeft: 7,
        paddingRight: 7,
        paddingTop: 2,
        paddingBottom: 2,
      }}
    >
      <Text fontSize={10} fontWeight="semibold" color={theme.muted}>
        {MANAGED_BADGE}
      </Text>
    </View>
  );
}
