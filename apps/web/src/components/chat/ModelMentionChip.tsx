import { useGT } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { modelMentionSlugCandidates } from "@t3tools/client-runtime/composer-model-mentions";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  delegateEfforts,
  type Delegation,
  formatDelegation,
  parseDelegation,
} from "@t3tools/client-runtime/moorage-delegation";
import { delegateModelLabel } from "@t3tools/client-runtime/moorage-delegation-text";
import { anyAccountDriver, anyAccountId } from "@t3tools/shared/moorageAnyAccount";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { brandProviderInstanceEntries, deriveProviderInstanceEntries } from "~/providerInstances";
import { serverEnvironment } from "~/state/server";
import { contextChipAccentWithHueOf } from "~/themePalette";
import { ContextChipPopover } from "../contextChipParts";
import { DelegateChip } from "../../moorage/delegate/DelegateChip";
import { providerClients } from "../settings/providerDriverMeta";
import { ProviderInstanceIcon, providerLogoColor } from "./ProviderInstanceIcon";
import { getDisplayModelName } from "./providerIconUtils";

interface ModelMentionPresentation {
  /** The known model the mention names, which may leave a closing quote or `’s` of it as text. */
  readonly slug: string;
  readonly label: string;
  readonly providerLabel: string;
  readonly driverKind: ProviderDriverKind;
  readonly providerDisplayName: string;
  readonly acpRegistryAgentId: string | undefined;
  readonly acpRegistryIconUrl: string | undefined;
  /** Null when it stands for any account of its provider. */
  readonly accountName: string | null;
  readonly shortLabel: string;
  readonly efforts: ReturnType<typeof delegateEfforts>["efforts"];
}

function presentationsEqual(left: ModelMentionPresentation, right: ModelMentionPresentation) {
  return (
    left.slug === right.slug &&
    left.label === right.label &&
    left.providerLabel === right.providerLabel &&
    left.driverKind === right.driverKind &&
    left.providerDisplayName === right.providerDisplayName &&
    left.acpRegistryAgentId === right.acpRegistryAgentId &&
    left.acpRegistryIconUrl === right.acpRegistryIconUrl &&
    left.accountName === right.accountName &&
    left.shortLabel === right.shortLabel &&
    left.efforts.length === right.efforts.length &&
    left.efforts.every(
      ({ id, label }, index) =>
        id === right.efforts[index]?.id && label === right.efforts[index]?.label,
    )
  );
}

// Keyed per mention so provider status pushes don't rerender every message that names a model.
const modelMentionPresentationAtom = Atom.family((key: string) =>
  Atom.make((get): ModelMentionPresentation | null => {
    const [environmentId, instanceId, model] = key.split("\u0000") as [string, string, string];
    if (!environmentId) return null;
    const config = get(serverEnvironment.configValueAtom(environmentId as EnvironmentId));
    const providers = config?.providers ?? [];
    const anyOf = anyAccountDriver(instanceId, providers);
    const accounts = providers.filter((candidate) =>
      anyOf === null ? candidate.instanceId === instanceId : candidate.driver === anyOf,
    );
    const known = modelMentionSlugCandidates(model)
      .flatMap((slug) =>
        accounts.map((provider) => ({
          provider,
          option: provider.models.find((candidate) => candidate.slug === slug),
        })),
      )
      .find(({ option }) => option !== undefined);
    const provider = known?.provider;
    const option = known?.option;
    if (!config || !provider || !option) return null;
    const [entry] = brandProviderInstanceEntries(
      deriveProviderInstanceEntries([provider]),
      config.settings,
    );
    if (!entry) return null;
    const next: ModelMentionPresentation = {
      slug: option.slug,
      label: getDisplayModelName(option),
      providerLabel: option.subProvider ?? entry.displayName,
      driverKind: entry.driverKind,
      providerDisplayName:
        anyOf === null
          ? entry.displayName
          : (providerClients.get(entry.driverKind)?.label ?? entry.displayName),
      acpRegistryAgentId: entry.acpRegistryAgentId,
      acpRegistryIconUrl: entry.acpRegistryIconUrl,
      accountName: anyOf === null ? entry.displayName : null,
      shortLabel: delegateModelLabel(option, entry.driverKind),
      efforts: delegateEfforts(option).efforts,
    };
    const previous = Option.getOrNull(get.self<ModelMentionPresentation | null>());
    return previous && presentationsEqual(previous, next) ? previous : next;
  }).pipe(Atom.withLabel("model-mention-presentation")),
);

export function modelMentionKey(instanceId: string, model: string): string {
  return `${instanceId}\u0000${model}`;
}

// Keeps its identity until the environment's models change, so status pushes don't reconcile the composer.
export const modelMentionKeysAtom = Atom.family((environmentId: string) =>
  Atom.make((get): ReadonlySet<string> => {
    const config = environmentId
      ? get(serverEnvironment.configValueAtom(environmentId as EnvironmentId))
      : null;
    const next = new Set(
      config?.providers.flatMap((provider) =>
        provider.models.flatMap((option) => [
          modelMentionKey(provider.instanceId, option.slug),
          modelMentionKey(anyAccountId(provider.driver), option.slug),
        ]),
      ),
    );
    const previous = Option.getOrNull(get.self<ReadonlySet<string>>());
    return previous && previous.size === next.size && [...next].every((key) => previous.has(key))
      ? previous
      : next;
  }).pipe(Atom.withLabel("model-mention-keys")),
);

function logoAccent(driverKind: ProviderDriverKind): string | undefined {
  const color = providerLogoColor(driverKind);
  return (color && contextChipAccentWithHueOf("model", color)) || undefined;
}

export function ModelMentionChip(props: {
  environmentId: EnvironmentId | null;
  instanceId: string;
  model: string;
  source: string;
  /** Set in the composer, where work handed over can still be changed. */
  onChangeDelegation?: ((next: Delegation | null, source: string) => void) | undefined;
  onReturnFocus?: (() => void) | undefined;
}) {
  const gt = useGT();
  const presentation = useAtomValue(
    modelMentionPresentationAtom(
      `${props.environmentId ?? ""}\u0000${modelMentionKey(props.instanceId, props.model)}`,
    ),
  );
  if (!presentation) return props.source;
  const accent = logoAccent(presentation.driverKind);
  // An effort after the model ends its name, so only a mention that ends with the model has a tail.
  const tail = props.source.endsWith(props.model)
    ? props.model.slice(presentation.slug.length)
    : "";
  const source = props.source.slice(0, props.source.length - tail.length);
  const delegation = parseDelegation(source);
  const { onChangeDelegation } = props;
  const chip =
    delegation && props.environmentId ? (
      <DelegateChip
        environmentId={props.environmentId}
        delegation={delegation}
        model={presentation}
        source={source}
        accent={accent}
        onReturnFocus={props.onReturnFocus}
        onChange={
          onChangeDelegation &&
          ((next) => onChangeDelegation(next, next ? formatDelegation(next) : ""))
        }
      />
    ) : (
      <ContextChipPopover
        kind="neutral"
        accent={accent}
        icon={
          <ProviderInstanceIcon
            driverKind={presentation.driverKind}
            displayName={presentation.providerDisplayName}
            acpRegistryAgentId={presentation.acpRegistryAgentId}
            acpRegistryIconUrl={presentation.acpRegistryIconUrl}
            className="z-auto"
            iconClassName="size-[1em]"
          />
        }
        label={presentation.label}
        accessibleLabel={gt`Model ${{ label: presentation.label }}`}
        copyMarkdown={source}
      >
        <div className="space-y-1 p-2 text-sm">
          <p className="font-medium">{presentation.label}</p>
          <p className="text-muted-foreground">{presentation.providerLabel}</p>
          <p className="font-mono text-xs text-muted-foreground">{source}</p>
        </div>
      </ContextChipPopover>
    );
  return tail ? (
    <>
      {chip}
      {tail}
    </>
  ) : (
    chip
  );
}
