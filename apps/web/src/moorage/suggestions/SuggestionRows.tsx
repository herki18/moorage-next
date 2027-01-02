/* oxlint-disable t3code/no-untranslated-copy -- Moorage Next's own copy, English only */
import {
  SUGGESTION_SOURCE_TITLE,
  SUGGESTION_SOURCES,
} from "@t3tools/client-runtime/moorage-suggestions";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_UNIFIED_SETTINGS, type PromptSuggestionSource } from "@t3tools/contracts/settings";
import { ArrowDownIcon, ArrowUpIcon, XIcon } from "lucide-react";

import { ProviderModelPicker } from "~/components/chat/ProviderModelPicker";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
} from "~/components/settings/settingsLayout";
import { useSettingsScope } from "~/components/settings/SettingsScopeContext";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "~/components/settings/useScopedSettings";
import { Button } from "~/components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { getTextGenerationModelOptionsByInstance } from "~/modelSelection";
import { useEnvironmentProvidersIgnoringCheckedAt } from "~/state/environments";
import { EMPTY_SERVER_PROVIDERS } from "~/state/server";
import { useTextGenerationTargets } from "~/textGenerators";

const SOURCE_KEYS = ["promptSuggestionSource"] as const;
const FALLBACK_KEYS = ["promptSuggestionFallbacks"] as const;

const sameModel = (left: ModelSelection, right: ModelSelection) =>
  left.instanceId === right.instanceId && left.model === right.model;

/** Who writes suggested prompts, and the accounts that step in. Nothing where the server can't. */
export function SuggestionRows() {
  const { connectedEnvironments } = useSettingsScope();
  const able = connectedEnvironments.filter(
    ({ serverConfig }) => serverConfig?.environment.capabilities.moorageSuggestions === true,
  );
  if (able.length === 0) return null;
  return (
    <>
      <SourceRow />
      {/* An account has another id on each computer, so a list fits only one of them. */}
      {connectedEnvironments.length === 1 ? <FallbackRow /> : <ChooseComputerRow />}
    </>
  );
}

function SourceRow() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(SOURCE_KEYS);
  const fallback = DEFAULT_UNIFIED_SETTINGS.promptSuggestionSource;
  return (
    <SettingsRow
      serverScoped
      settingKeys={SOURCE_KEYS}
      title={SUGGESTION_SOURCE_TITLE}
      description="Auto shows what the provider sends, and a small model writes one where nothing comes. Always a small model takes far less of your plan in long threads, but sees only the latest messages."
      resetAction={
        mixed || settings.promptSuggestionSource !== fallback ? (
          <SettingResetButton
            ariaLabel="Reset who writes suggestions to default"
            onClick={() => updateSettings({ promptSuggestionSource: fallback })}
          />
        ) : null
      }
      control={
        <Select
          value={mixed ? null : settings.promptSuggestionSource}
          disabled={!settings.promptSuggestionsEnabled}
          onValueChange={(value) => {
            if (value !== null) updateSettings({ promptSuggestionSource: value });
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-56" aria-label={SUGGESTION_SOURCE_TITLE}>
            <SelectValue>
              {(value: PromptSuggestionSource | null) =>
                SUGGESTION_SOURCES.find(({ source }) => source === value)?.label ?? "Mixed"
              }
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {SUGGESTION_SOURCES.map(({ source, label }) => (
              <SelectItem hideIndicator key={source} value={source}>
                {label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

const FALLBACK_TITLE = "Accounts that step in";

function ChooseComputerRow() {
  return (
    <SettingsRow
      serverScoped
      settingKeys={FALLBACK_KEYS}
      title={FALLBACK_TITLE}
      description="Each computer has its own accounts. Choose one computer above to see and change them."
    />
  );
}

function FallbackRow() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { environment, target } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const fallbacks = settings.promptSuggestionFallbacks;
  const { providers, entries } = useTextGenerationTargets({
    environmentId,
    settings,
    providers: (
      (environmentId && providersByEnvironment.get(environmentId)) ||
      EMPTY_SERVER_PROVIDERS
    ).filter((provider) => provider.supportsTextGeneration !== false),
    projectId: target?.projectId ?? null,
    selections: fallbacks,
  });
  const models = getTextGenerationModelOptionsByInstance(settings, providers);
  const first = entries.find(({ enabled, isAvailable }) => enabled && isAvailable);
  const save = (next: ReadonlyArray<ModelSelection>) =>
    updateSettings({ promptSuggestionFallbacks: next });
  const move = (index: number, to: number) => {
    const next = [...fallbacks];
    next.splice(to, 0, ...next.splice(index, 1));
    save(next);
  };
  const nameOf = ({ instanceId, model }: ModelSelection) => ({
    account:
      entries.find((entry) => entry.instanceId === instanceId)?.displayName ??
      "An account that is gone",
    model: models.get(instanceId)?.find(({ slug }) => slug === model)?.name ?? model,
  });
  return (
    <SettingsRow
      serverScoped
      settingKeys={FALLBACK_KEYS}
      title={FALLBACK_TITLE}
      description="Tried from top to bottom when the thread's own account has less than 20% left or fails. They get the thread's latest messages, so add only accounts that may read them."
      resetAction={
        fallbacks.length > 0 ? (
          <SettingResetButton
            ariaLabel="Remove all accounts that step in"
            onClick={() => save([])}
          />
        ) : null
      }
      control={
        first === undefined ? null : (
          <ProviderModelPicker
            environmentId={environmentId}
            activeInstanceId={first.instanceId}
            model=""
            lockedProvider={null}
            instanceEntries={entries}
            modelOptionsByInstance={models}
            popupAlign="end"
            triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
            triggerLabel="Add an account"
            settingLabel={FALLBACK_TITLE}
            disabled={!settings.promptSuggestionsEnabled}
            onInstanceModelChange={(instanceId: ProviderInstanceId, model: string) => {
              const added = { instanceId, model };
              if (!fallbacks.some((saved) => sameModel(saved, added))) save([...fallbacks, added]);
            }}
          />
        )
      }
    >
      {fallbacks.length === 0 ? null : (
        <ol
          aria-label="Accounts that step in, first choice first"
          className="mt-3 mb-2 divide-y divide-border/60 rounded-lg border border-border/60"
        >
          {fallbacks.map((selection, index) => {
            const { account, model } = nameOf(selection);
            const name = `${model} on ${account}`;
            return (
              <li
                key={`${selection.instanceId} ${selection.model}`}
                className="flex items-center gap-2 py-1.5 ps-3 pe-1.5"
              >
                <span className="w-4 text-xs tabular-nums text-muted-foreground">{index + 1}</span>
                <span className="min-w-0 flex-1 text-sm leading-5 break-words">
                  {model} <span className="text-muted-foreground">{account}</span>
                </span>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost-muted"
                  disabled={index === 0}
                  aria-label={`Move ${name} up`}
                  onClick={() => move(index, index - 1)}
                >
                  <ArrowUpIcon />
                </Button>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost-muted"
                  disabled={index === fallbacks.length - 1}
                  aria-label={`Move ${name} down`}
                  onClick={() => move(index, index + 1)}
                >
                  <ArrowDownIcon />
                </Button>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={`Remove ${name}`}
                  onClick={() => save(fallbacks.filter((_, at) => at !== index))}
                >
                  <XIcon />
                </Button>
              </li>
            );
          })}
        </ol>
      )}
    </SettingsRow>
  );
}
