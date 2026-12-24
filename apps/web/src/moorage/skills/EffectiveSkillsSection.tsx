import type { AgentToolsSkill } from "@t3tools/contracts/agentTools";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import { T, part, plural, useGT, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  BookOpenIcon,
  ChevronDownIcon,
  ChevronRightIcon,
} from "lucide-react";
import { useState } from "react";

import { ThreadDetailsControl } from "~/components/chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "~/components/chat/ThreadDetailsSection";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
} from "~/components/chat/threadDetailsPanelStyles";
import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Spinner } from "~/components/ui/spinner";
import { cn } from "~/lib/utils";
import { useProjects } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { ALL_SCOPE, type ProductEntry } from "../products/data";
import { useProducts } from "../products/store";
import { useSkillsHome } from "./data";
import {
  moorageSkillBareName,
  parseMoorageSkillSource,
  resolveMoorageProjectSlugForCheckout,
  resolveMoorageSkillRouteScope,
  resolveMoorageSkillScopeName,
} from "./useThreadMoorageSkills";

export interface EffectiveSkillsSectionProps {
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | undefined;
  readonly threadId?: ThreadId | undefined;
  readonly variant: "settings" | "thread-details";
  readonly sectionId?: string | undefined;
  readonly workspaceRoot?: string | undefined;
}

function SkillSourceBadge({
  skill,
  products,
  compact,
}: {
  readonly skill: AgentToolsSkill;
  readonly products: ReadonlyArray<ProductEntry>;
  readonly compact: boolean;
}) {
  const gt = useGT();
  const parsed = parseMoorageSkillSource(skill.source);
  if (parsed !== null) {
    const bareName = moorageSkillBareName(skill.name);
    const routeScope = resolveMoorageSkillRouteScope(parsed, products);
    const scopeName = resolveMoorageSkillScopeName(parsed, products);
    const scopeHint =
      parsed.kind === "shared"
        ? gt({ context: "skill ownership scope" })`Shared`
        : parsed.kind === "product"
          ? !compact && scopeName !== null
            ? gt({ context: "skill ownership scope" })`Product · ${{ name: scopeName }}`
            : gt({ context: "skill ownership scope" })`Product`
          : !compact && scopeName !== null
            ? gt({ context: "skill ownership scope" })`Project · ${{ name: scopeName }}`
            : gt({ context: "skill ownership scope" })`Project`;
    const badgeLabel =
      skill.version !== undefined
        ? gt`Moorage v${{ version: skill.version }} · ${{ scope: scopeHint }}`
        : gt`Moorage · ${{ scope: scopeHint }}`;
    const tooltipLabel =
      scopeName !== null
        ? gt`Open ${{ skill: bareName }} in Moorage Skills (${{ scope: scopeName }})`
        : gt`Open ${{ skill: bareName }} in Moorage Skills`;

    return (
      <SharedTooltipTrigger
        label={tooltipLabel}
        side={compact ? "left" : "top"}
        render={
          <Badge
            size="sm"
            variant="info"
            aria-label={tooltipLabel}
            render={
              <Link
                to="/products/$projectSlug"
                params={{ projectSlug: routeScope }}
                search={{ view: "skills", skill: bareName }}
              />
            }
          />
        }
      >
        <BookOpenIcon aria-hidden />
        <span className="max-w-44 truncate">{badgeLabel}</span>
      </SharedTooltipTrigger>
    );
  }

  const providerCount = skill.providers.length;
  const localLabel =
    providerCount > 0
      ? gt`${plural(
          { count: providerCount },
          {
            one: part`Local · ${{ count: providerCount }} provider`,
            other: part`Local · ${{ count: providerCount }} providers`,
          },
        )}`
      : gt({ context: "skill source badge" })`Local`;

  if (providerCount > 0) {
    return (
      <SharedTooltipTrigger
        label={skill.providers.join(", ")}
        side={compact ? "left" : "top"}
        render={<Badge size="sm" variant="secondary" />}
      >
        {localLabel}
      </SharedTooltipTrigger>
    );
  }

  return (
    <Badge size="sm" variant="secondary">
      {localLabel}
    </Badge>
  );
}

function ShadowWarningCallout({
  warning,
  compact,
}: {
  readonly warning: string;
  readonly compact: boolean;
}) {
  return (
    <div
      role="note"
      className={cn(
        "flex items-start gap-1.5 rounded-md border border-warning/30 bg-warning/8 text-warning-foreground dark:bg-warning/12",
        compact
          ? "mt-1 px-2 py-1 text-2xs leading-snug"
          : "mt-1.5 px-2.5 py-1.5 text-xs leading-snug",
      )}
    >
      <AlertTriangleIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 break-words">{warning}</span>
    </div>
  );
}

function EffectiveSkillRow({
  skill,
  products,
  compact,
}: {
  readonly skill: AgentToolsSkill;
  readonly products: ReadonlyArray<ProductEntry>;
  readonly compact: boolean;
}) {
  const description = skill.description?.trim() ?? "";

  if (compact) {
    return (
      <li className="px-2.5 py-1.5">
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              className={cn(
                "truncate font-mono text-xs font-medium",
                skill.enabled ? "text-foreground/90" : "text-muted-foreground line-through",
              )}
            >
              {skill.name}
            </span>
            {!skill.enabled ? (
              <Badge size="sm" variant="outline">
                <T context="skill status">Disabled</T>
              </Badge>
            ) : null}
          </div>
          <SkillSourceBadge skill={skill} products={products} compact />
        </div>
        {description ? (
          <p className="mt-0.5 truncate text-2xs text-muted-foreground">{description}</p>
        ) : null}
        {skill.shadowWarning ? (
          <ShadowWarningCallout warning={skill.shadowWarning} compact />
        ) : null}
      </li>
    );
  }

  return (
    <div className="px-3 py-2.5 transition-colors first:rounded-t-xl last:rounded-b-xl hover:bg-muted/25 sm:px-4">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={cn(
              "min-w-0 truncate font-mono text-sm font-medium",
              skill.enabled ? "text-foreground" : "text-muted-foreground line-through",
            )}
          >
            {skill.name}
          </span>
          {!skill.enabled ? (
            <Badge size="sm" variant="outline">
              <T context="skill status">Disabled</T>
            </Badge>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <SkillSourceBadge skill={skill} products={products} compact={false} />
        </div>
      </div>
      {description ? (
        <p className="mt-0.5 truncate text-xs text-muted-foreground">{description}</p>
      ) : null}
      {skill.shadowWarning ? (
        <ShadowWarningCallout warning={skill.shadowWarning} compact={false} />
      ) : null}
    </div>
  );
}

export function EffectiveSkillsSection({
  environmentId,
  projectId,
  threadId,
  variant,
  sectionId,
  workspaceRoot,
}: EffectiveSkillsSectionProps) {
  const gt = useGT();
  const m = useMessages();
  const products = useProducts();
  const projects = useProjects();
  const { keepsSkills } = useSkillsHome();
  const [expanded, setExpanded] = useState(false);

  const query = useEnvironmentQuery(
    serverEnvironment.toolsList({
      environmentId,
      input: {
        ...(projectId !== undefined ? { projectId } : {}),
        ...(threadId !== undefined ? { threadId } : {}),
      },
    }),
    m,
  );

  const folder =
    projectId === undefined
      ? null
      : (projects.find(
          (candidate) => candidate.environmentId === environmentId && candidate.id === projectId,
        ) ?? null);
  const manageScopeSlug = resolveMoorageProjectSlugForCheckout({ products, folder }) ?? ALL_SCOPE;

  const skills = query.data?.skills ?? [];
  const orderedSkills =
    variant === "thread-details"
      ? skills.toSorted((left, right) => {
          const leftPriority =
            (left.shadowWarning ? 2 : 0) + (parseMoorageSkillSource(left.source) !== null ? 1 : 0);
          const rightPriority =
            (right.shadowWarning ? 2 : 0) +
            (parseMoorageSkillSource(right.source) !== null ? 1 : 0);
          if (leftPriority !== rightPriority) return rightPriority - leftPriority;
          return left.name.localeCompare(right.name);
        })
      : skills;
  const warningCount = skills.filter((skill) => Boolean(skill.shadowWarning)).length;
  const enabledCount = skills.filter((skill) => skill.enabled).length;

  if (variant === "thread-details") {
    if (query.data === null || skills.length === 0) return null;
    const Chevron = expanded ? ChevronDownIcon : ChevronRightIcon;
    const warningAriaLabel = gt`${plural(
      { count: warningCount },
      {
        one: part`${{ count: warningCount }} skill shadowing warning`,
        other: part`${{ count: warningCount }} skill shadowing warnings`,
      },
    )}`;

    return (
      <ThreadDetailsSection
        data-thread-skills-panel
        headingId="thread-details-skills-heading"
        title={gt`Effective skills`}
        showHeading={false}
        separated={false}
      >
        <div>
          <ThreadDetailsControl
            variant="ghost"
            size="sm"
            aria-expanded={expanded}
            onClick={() => setExpanded((current) => !current)}
          >
            <BookOpenIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
            <span className="truncate">
              <T>Skills</T>
            </span>
            <Chevron aria-hidden className={THREAD_DETAILS_PANEL_CHEVRON_CLASS} />
            <span className="ms-auto flex shrink-0 items-center gap-1.5">
              {warningCount > 0 ? (
                <Badge size="sm" variant="warning" aria-label={warningAriaLabel}>
                  <AlertTriangleIcon aria-hidden />
                  {warningCount}
                </Badge>
              ) : null}
              <span className="text-xs font-normal text-muted-foreground tabular-nums">
                {enabledCount}
              </span>
            </span>
          </ThreadDetailsControl>
          {expanded ? (
            <div className="pt-0.5">
              <ul className="m-0 list-none divide-y divide-border/50 p-0">
                {orderedSkills.map((skill) => (
                  <EffectiveSkillRow
                    key={`${skill.source ?? "local"}:${skill.name}`}
                    skill={skill}
                    products={products}
                    compact
                  />
                ))}
              </ul>
              {keepsSkills ? (
                <ThreadDetailsControl
                  variant="ghost"
                  size="sm"
                  tone="muted"
                  render={
                    <Link
                      to="/products/$projectSlug"
                      params={{ projectSlug: manageScopeSlug }}
                      search={{ view: "skills" }}
                    />
                  }
                >
                  <ArrowRightIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
                  <span className="min-w-0 flex-1 truncate">
                    <T>Manage skills</T>
                  </span>
                </ThreadDetailsControl>
              ) : null}
            </div>
          ) : null}
        </div>
      </ThreadDetailsSection>
    );
  }

  const headerAction = (
    <div className="flex flex-wrap items-center gap-2">
      {warningCount > 0 ? (
        <Badge size="sm" variant="warning">
          <AlertTriangleIcon aria-hidden />
          {gt`${plural(
            { count: warningCount },
            {
              one: part`${{ count: warningCount }} shadowing warning`,
              other: part`${{ count: warningCount }} shadowing warnings`,
            },
          )}`}
        </Badge>
      ) : null}
      {keepsSkills ? (
        <Button
          size="sm"
          variant="outline"
          render={
            <Link
              to="/products/$projectSlug"
              params={{ projectSlug: manageScopeSlug }}
              search={{ view: "skills" }}
            />
          }
        >
          <BookOpenIcon aria-hidden />
          <T>Manage skills</T>
        </Button>
      ) : null}
    </div>
  );

  const description = (
    <>
      {projectId !== undefined ? (
        <T>
          Skills active for agents in this project, including Moorage managed skills and provider
          skills.
        </T>
      ) : (
        <T>
          Skills active for agents on this environment, including Moorage managed skills and
          provider skills.
        </T>
      )}
      {workspaceRoot ? (
        <span className="block truncate font-mono text-xs">{workspaceRoot}</span>
      ) : null}
    </>
  );

  const resolvedSectionId = sectionId ?? "effective-skills";

  if (query.data === null) {
    return (
      <SettingsSection
        id={resolvedSectionId}
        title={gt`Effective skills`}
        description={description}
        headerAction={headerAction}
      >
        {query.error === null ? (
          <SettingsRow
            title={
              <span className="inline-flex items-center gap-2">
                <Spinner size="sm" tone="muted" />
                <T>Loading effective skills…</T>
              </span>
            }
            role="status"
            aria-live="polite"
            aria-busy="true"
          />
        ) : (
          <SettingsRow
            title={<T>Couldn't load effective skills</T>}
            description={<span role="alert">{query.error}</span>}
            control={
              <Button variant="outline" size="sm" onClick={() => query.refresh()}>
                <T>Try again</T>
              </Button>
            }
          />
        )}
      </SettingsSection>
    );
  }

  if (skills.length === 0) {
    return (
      <SettingsSection
        id={resolvedSectionId}
        title={gt`Effective skills`}
        description={description}
        headerAction={headerAction}
      >
        <SettingsRow
          title={<T>No active skills</T>}
          description={
            projectId !== undefined ? (
              <T>No provider or Moorage managed skills are active in this project.</T>
            ) : (
              <T>No provider or Moorage managed skills are active on this environment.</T>
            )
          }
        />
      </SettingsSection>
    );
  }

  return (
    <SettingsSection
      id={resolvedSectionId}
      title={gt`Effective skills`}
      description={description}
      headerAction={headerAction}
    >
      {skills.map((skill) => (
        <EffectiveSkillRow
          key={`${skill.source ?? "local"}:${skill.name}`}
          skill={skill}
          products={products}
          compact={false}
        />
      ))}
    </SettingsSection>
  );
}
