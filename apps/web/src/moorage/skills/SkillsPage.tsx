/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import {
  resolveSkillInheritanceAt,
  skillHasStaleOrBrokenPin,
  skillScopeMatchesContext,
} from "@t3tools/client-runtime/moorage-skills";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  MoorageResolvedSkill,
  MoorageSkillProposal,
  MoorageSkillSummary,
} from "@t3tools/contracts/moorageSkills";
import { useNavigate } from "@tanstack/react-router";
import {
  ArchiveIcon,
  BookOpenIcon,
  BoxesIcon,
  CheckCircle2Icon,
  FolderGit2Icon,
  GlobeIcon,
  InboxIcon,
  LayersIcon,
  PlusIcon,
  SearchIcon,
  TerminalIcon,
  UnplugIcon,
  UploadIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { PageEmptyState } from "~/components/PageEmptyState";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { ScrollArea } from "~/components/ui/scroll-area";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useSidebarVisibility } from "~/components/ui/sidebar";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { ArtifactAge } from "../artifacts/ArtifactAge";
import { PagePanel } from "../panel/PagePanel";
import type { ProductEntry, WorkScope } from "../products/data";
import type { ProjectSearch } from "../products/projectSearch";
import { useProducts } from "../products/store";
import { PageSidebar, PageSidebarChoices, PageSidebarSection } from "../sidebar/PageSidebar";
import {
  formatSkillActor,
  formatSkillScope,
  useMayChangeSkills,
  usePendingSkillProposals,
  useResolvedProjectSkills,
  useSkillsHome,
  useSkillsList,
} from "./data";
import { ImportSkillDialog, NewProposalReviewDialog, NewSkillDialog } from "./SkillDialogs";
import { hasStoredSkillDraft } from "./skillDraft";
import { SkillWorkspace } from "./SkillWorkspace";

type SkillsFilter = "all" | "active" | "proposals" | "shared" | "product" | "project" | "retired";

const FILTER_GROUPS: ReadonlyArray<{
  readonly title: string;
  readonly items: ReadonlyArray<{
    readonly value: SkillsFilter;
    readonly label: string;
    readonly icon: LucideIcon;
  }>;
}> = [
  {
    title: "Skills",
    items: [
      { value: "all", label: "All", icon: LayersIcon },
      { value: "active", label: "Active here", icon: CheckCircle2Icon },
      { value: "proposals", label: "Pending proposals", icon: InboxIcon },
    ],
  },
  {
    title: "Scope",
    items: [
      { value: "shared", label: "Shared", icon: GlobeIcon },
      { value: "product", label: "Product", icon: BoxesIcon },
      { value: "project", label: "Project", icon: FolderGit2Icon },
      { value: "retired", label: "Retired", icon: ArchiveIcon },
    ],
  },
];

function isSkillActiveInScope(
  skill: MoorageSkillSummary,
  scope: WorkScope,
  resolvedMap: ReadonlyMap<string, MoorageResolvedSkill>,
): boolean {
  if (skill.retiredAt !== null) return false;
  if (scope.project !== null) {
    return resolvedMap.has(skill.name);
  }
  if (scope.product !== null) {
    const productSlug = scope.product.slug;
    const atProduct = resolveSkillInheritanceAt({
      skill,
      target: { kind: "product", slug: productSlug },
    });
    if (atProduct.mode === "listed" || atProduct.mode === "on_request") return true;
    return scope.product.projects.some((project) => {
      const atProject = resolveSkillInheritanceAt({
        skill,
        target: { kind: "project", slug: project.slug },
        parentProductSlug: productSlug,
      });
      return atProject.mode === "listed" || atProject.mode === "on_request";
    });
  }
  return skill.bindings.some(
    (binding) => binding.mode === "listed" || binding.mode === "on_request",
  );
}

function matchesFilter(
  skill: MoorageSkillSummary,
  filter: SkillsFilter,
  scope: WorkScope,
  resolvedMap: ReadonlyMap<string, MoorageResolvedSkill>,
): boolean {
  if (filter === "retired") return skill.retiredAt !== null;
  if (skill.retiredAt !== null) return false;
  switch (filter) {
    case "all":
      return skillScopeMatchesContext({
        skill,
        productSlug: scope.product?.slug ?? null,
        projectSlug: scope.project?.slug ?? null,
        productProjectSlugs:
          scope.product !== null
            ? new Set(scope.product.projects.map((project) => project.slug))
            : undefined,
      });
    case "active":
      return isSkillActiveInScope(skill, scope, resolvedMap);
    case "proposals":
      return skill.pendingProposalCount > 0;
    case "shared":
      return skill.scope.kind === "shared";
    case "product":
      return (
        skill.scope.kind === "product" &&
        (scope.product === null || skill.scope.slug === scope.product.slug)
      );
    case "project": {
      if (skill.scope.kind !== "project") return false;
      const skillProjectSlug = skill.scope.slug;
      return scope.project !== null
        ? skillProjectSlug === scope.project.slug
        : scope.product !== null
          ? scope.product.projects.some((project) => project.slug === skillProjectSlug)
          : true;
    }
  }
}

function matchesSearch(skill: MoorageSkillSummary, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (needle === "") return true;
  return (
    skill.name.toLowerCase().includes(needle) || skill.description.toLowerCase().includes(needle)
  );
}

function FilterIcon({ filter }: { readonly filter: SkillsFilter }) {
  for (const group of FILTER_GROUPS) {
    const found = group.items.find((item) => item.value === filter);
    if (found) {
      const Icon = found.icon;
      return <Icon aria-hidden className="size-4 shrink-0" />;
    }
  }
  return <LayersIcon aria-hidden className="size-4 shrink-0" />;
}

function filterLabel(filter: SkillsFilter): string {
  for (const group of FILTER_GROUPS) {
    const found = group.items.find((item) => item.value === filter);
    if (found) return found.label;
  }
  return "All";
}

function SkillsSidebar({
  filter,
  query,
  countOf,
  onFilter,
  onQuery,
}: {
  readonly filter: SkillsFilter;
  readonly query: string;
  readonly countOf: (filter: SkillsFilter) => number;
  readonly onFilter: (next: SkillsFilter) => void;
  readonly onQuery: (next: string) => void;
}) {
  return (
    <>
      <PageSidebarSection>
        <Input
          aria-label="Find a skill by name or description"
          placeholder="Find a skill"
          value={query}
          maxLength={200}
          onChange={(event) => onQuery(event.target.value)}
        />
      </PageSidebarSection>
      {FILTER_GROUPS.map(({ title, items }) => (
        <PageSidebarChoices<SkillsFilter>
          key={title}
          title={title}
          value={filter}
          options={items.map((item) => ({
            value: item.value,
            label: item.label,
            icon: <FilterIcon filter={item.value} />,
            count: countOf(item.value),
          }))}
          onChange={onFilter}
        />
      ))}
    </>
  );
}

function FilterSelect({
  filter,
  countOf,
  onFilter,
}: {
  readonly filter: SkillsFilter;
  readonly countOf: (filter: SkillsFilter) => number;
  readonly onFilter: (next: SkillsFilter) => void;
}) {
  return (
    <Select value={filter} onValueChange={(next) => (next === null ? undefined : onFilter(next))}>
      <SelectTrigger size="sm" aria-label="Filter skills">
        <SelectValue>
          <span className="flex min-w-0 items-center gap-2">
            <FilterIcon filter={filter} />
            <span className="min-w-0 flex-1 truncate">{filterLabel(filter)}</span>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {countOf(filter)}
            </span>
          </span>
        </SelectValue>
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false}>
        {FILTER_GROUPS.map(({ title, items }) => (
          <SelectGroup key={title}>
            <SelectGroupLabel>{title}</SelectGroupLabel>
            {items.map((item) => (
              <SelectItem key={item.value} value={item.value} hideIndicator>
                <span className="flex min-w-0 items-center gap-2">
                  <FilterIcon filter={item.value} />
                  <span className="min-w-0 flex-1 truncate">{item.label}</span>
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                    {countOf(item.value)}
                  </span>
                </span>
              </SelectItem>
            ))}
          </SelectGroup>
        ))}
      </SelectPopup>
    </Select>
  );
}

function SkillRow({
  environmentId,
  skill,
  products,
  resolved,
  selected,
  onOpen,
}: {
  readonly environmentId: EnvironmentId;
  readonly skill: MoorageSkillSummary;
  readonly products: ReadonlyArray<ProductEntry>;
  readonly resolved: MoorageResolvedSkill | undefined;
  readonly selected: boolean;
  readonly onOpen: (name: string) => void;
}) {
  const pinStatus = skillHasStaleOrBrokenPin(skill);
  const hasDraft = hasStoredSkillDraft(environmentId, skill.name);
  const scopeLabel = formatSkillScope(skill.scope, products);

  return (
    <button
      type="button"
      data-skill={skill.name}
      aria-current={selected ? "true" : undefined}
      onClick={() => onOpen(skill.name)}
      className={cn(
        "flex w-full min-w-0 items-center gap-3 border-b px-4 py-2.5 text-left outline-none transition-colors hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        selected && "bg-accent hover:bg-accent",
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-sm font-medium text-foreground">${skill.name}</span>
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            v{skill.headRev}
          </span>
          <Badge size="sm" variant={skill.retiredAt !== null ? "warning" : "outline"}>
            {skill.retiredAt !== null ? "Retired" : scopeLabel}
          </Badge>
          {resolved ? (
            <Badge size="sm" variant="secondary">
              {resolved.mode === "listed" ? "Listed" : "On request"}
            </Badge>
          ) : null}
          {hasDraft ? (
            <Badge size="sm" variant="info">
              Draft
            </Badge>
          ) : null}
        </div>
        <p className="mt-0.5 truncate text-xs text-muted-foreground">{skill.description}</p>
      </div>

      <div className="flex shrink-0 items-center gap-2.5 text-xs text-muted-foreground">
        {pinStatus.broken ? (
          <SharedTooltipTrigger
            render={
              <span
                aria-label="Broken pin"
                className="size-2 shrink-0 rounded-full bg-destructive"
              />
            }
            label="Broken pin: retired while pinned"
          />
        ) : pinStatus.stale ? (
          <SharedTooltipTrigger
            render={
              <span
                aria-label="Stale pin"
                className="size-2 shrink-0 rounded-full bg-warning-foreground"
              />
            }
            label="Stale pin: pinned to an older revision"
          />
        ) : null}

        {skill.pendingProposalCount > 0 ? (
          <Badge size="sm" variant="decision">
            {skill.pendingProposalCount}{" "}
            {skill.pendingProposalCount === 1 ? "proposal" : "proposals"}
          </Badge>
        ) : null}

        {skill.hasScripts ? (
          <SharedTooltipTrigger
            render={<TerminalIcon aria-label="Has scripts" className="size-3.5 shrink-0" />}
            label="Contains scripts"
          />
        ) : null}

        <span className="hidden w-14 text-right tabular-nums sm:inline">
          <ArtifactAge at={new Date(skill.updatedAt).toISOString()} />
        </span>
      </div>
    </button>
  );
}

function NewSkillProposalRow({
  proposal,
  products,
  onReview,
}: {
  readonly proposal: MoorageSkillProposal;
  readonly products: ReadonlyArray<ProductEntry>;
  readonly onReview: (proposal: MoorageSkillProposal) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onReview(proposal)}
      className="flex w-full min-w-0 items-center gap-3 border-b bg-decision/4 px-4 py-2.5 text-left outline-none transition-colors hover:bg-decision/10 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-sm font-medium text-foreground">
            ${proposal.skillName}
          </span>
          <Badge size="sm" variant="decision">
            Proposed new skill
          </Badge>
          <Badge size="sm" variant="outline">
            {formatSkillScope(proposal.scope, products)}
          </Badge>
        </div>
        <p className="mt-0.5 truncate text-xs text-muted-foreground">
          By {formatSkillActor(proposal.actor)}
          {proposal.note ? ` · ${proposal.note}` : ` · ${proposal.description}`}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
        {proposal.hasScripts ? (
          <TerminalIcon
            aria-label="Includes scripts"
            className="size-3.5 text-warning-foreground"
          />
        ) : null}
        <span className="hidden w-14 text-right tabular-nums sm:inline">
          <ArtifactAge at={new Date(proposal.createdAt).toISOString()} />
        </span>
      </div>
    </button>
  );
}

function Instead({
  title,
  description,
  children,
}: {
  readonly title: string;
  readonly description: string;
  readonly children?: ReactNode;
}) {
  return (
    <div className="flex flex-1 items-center justify-center p-6">
      <PageEmptyState icon={<UnplugIcon />} title={title} description={description}>
        {children}
      </PageEmptyState>
    </div>
  );
}

export function SkillsPage({
  scope,
  address,
}: {
  readonly scope: WorkScope;
  readonly address: ProjectSearch;
}) {
  const navigate = useNavigate();
  const products = useProducts();
  const sidebarShown = useSidebarVisibility();
  const narrow = useMediaQuery("max-lg");
  const { home, environmentId, keepsSkills } = useSkillsHome();
  const list = useSkillsList();
  const proposalsQuery = usePendingSkillProposals();
  const resolvedQuery = useResolvedProjectSkills(scope.project?.slug ?? null);
  const mayChange = useMayChangeSkills();

  const [filter, setFilter] = useState<SkillsFilter>("all");
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const [importing, setImporting] = useState(false);
  const [reviewingProposal, setReviewingProposal] = useState<MoorageSkillProposal | null>(null);

  const openSkillName = address.skill;
  const isWorkspaceOpen = openSkillName !== undefined;

  const resolvedMap = new Map(
    (resolvedQuery.resolved?.skills ?? []).map((entry) => [entry.name, entry]),
  );
  const newSkillProposals = proposalsQuery.proposals.filter(
    (entry) => entry.isNew && entry.status === "pending",
  );
  const existingNames = new Set(list.skills.map((skill) => skill.name));

  const countOf = (candidate: SkillsFilter) => {
    const skillCount = list.skills.filter((skill) =>
      matchesFilter(skill, candidate, scope, resolvedMap),
    ).length;
    if (candidate === "proposals") return skillCount + newSkillProposals.length;
    return skillCount;
  };

  const shownSkills = list.skills.filter(
    (skill) => matchesFilter(skill, filter, scope, resolvedMap) && matchesSearch(skill, query),
  );
  const shownNewProposals =
    filter === "proposals" || filter === "all"
      ? newSkillProposals.filter((proposal) => {
          const needle = query.trim().toLowerCase();
          if (needle === "") return true;
          return (
            proposal.skillName.toLowerCase().includes(needle) ||
            proposal.description.toLowerCase().includes(needle) ||
            proposal.note.toLowerCase().includes(needle)
          );
        })
      : [];

  const openSkill = (name: string) => {
    void navigate({
      to: "/products/$projectSlug",
      params: { projectSlug: scope.slug },
      search: { view: "skills", skill: name },
    });
  };

  const closeSkill = () => {
    void navigate({
      to: "/products/$projectSlug",
      params: { projectSlug: scope.slug },
      search: { view: "skills" },
      replace: true,
    });
  };

  if (home.state === "starting") {
    return (
      <p role="status" className="p-6 text-sm text-muted-foreground">
        Connecting to skills server…
      </p>
    );
  }

  if (home.server === null || !keepsSkills || environmentId === null) {
    return (
      <Instead
        title="Skills are not available on this server"
        description="Connect to a server that keeps Products and Skills to create and manage skill bundles."
      />
    );
  }

  return (
    <>
      <PageSidebar>
        <SkillsSidebar
          filter={filter}
          query={query}
          countOf={countOf}
          onFilter={(next) => {
            setFilter(next);
            if (isWorkspaceOpen) closeSkill();
          }}
          onQuery={setQuery}
        />
      </PageSidebar>

      <div className="relative flex min-h-0 flex-1">
        <div
          {...workspaceAreaProps("products", 1, "Skills list")}
          className={cn(
            "flex min-h-0 min-w-0 flex-1 flex-col outline-none",
            isWorkspaceOpen && "invisible absolute inset-0",
          )}
        >
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2">
            {sidebarShown ? (
              <span className="text-xs font-medium text-muted-foreground">
                {filterLabel(filter)} · {shownSkills.length + shownNewProposals.length}
              </span>
            ) : (
              <div className="min-w-40 max-w-52 flex-1">
                <FilterSelect filter={filter} countOf={countOf} onFilter={setFilter} />
              </div>
            )}

            {!sidebarShown && query.trim() ? (
              <Button
                size="sm"
                variant="ghost-muted"
                aria-label={`Clear search ${query.trim()}`}
                onClick={() => setQuery("")}
              >
                <SearchIcon />
                <span className="max-w-40 truncate">{query.trim()}</span>
                <XIcon />
              </Button>
            ) : null}

            {mayChange ? (
              <div className="ml-auto flex items-center gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!home.connected}
                  onClick={() => setImporting(true)}
                >
                  <UploadIcon />
                  <span>Import folder</span>
                </Button>
                <Button size="sm" disabled={!home.connected} onClick={() => setCreating(true)}>
                  <PlusIcon />
                  <span>New skill</span>
                </Button>
              </div>
            ) : null}
          </div>

          {!home.connected && list.skills.length > 0 ? (
            <div
              role="status"
              className="m-3 rounded-lg border border-warning/30 bg-warning-surface px-3 py-2 text-xs"
            >
              {home.server.label} is not connected. Showing the skills read last.
            </div>
          ) : null}

          {list.error !== null && list.skills.length === 0 ? (
            <Instead title="Could not load skills" description={list.error}>
              <Button size="sm" variant="outline" onClick={list.retry}>
                Retry
              </Button>
            </Instead>
          ) : (
            <ScrollArea className="min-h-0 flex-1">
              {list.loading ? (
                <p role="status" className="p-6 text-sm text-muted-foreground">
                  Loading skills…
                </p>
              ) : shownSkills.length === 0 && shownNewProposals.length === 0 ? (
                query.trim() !== "" ? (
                  <p className="px-4 py-10 text-center text-sm text-muted-foreground">
                    No skills match “{query.trim()}”.
                  </p>
                ) : filter === "all" && list.skills.length === 0 ? (
                  <div className="px-6 py-16">
                    <PageEmptyState
                      icon={<BookOpenIcon />}
                      title="No skills yet"
                      description="Create a versioned skill bundle or import an existing folder to share repeatable workflows across agents."
                    >
                      {mayChange ? (
                        <div className="flex flex-wrap justify-center gap-2">
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={!home.connected}
                            onClick={() => setImporting(true)}
                          >
                            <UploadIcon />
                            Import folder
                          </Button>
                          <Button
                            size="sm"
                            disabled={!home.connected}
                            onClick={() => setCreating(true)}
                          >
                            <PlusIcon />
                            New skill
                          </Button>
                        </div>
                      ) : null}
                    </PageEmptyState>
                  </div>
                ) : (
                  <p className="px-4 py-10 text-center text-sm text-muted-foreground">
                    {filter === "active"
                      ? "No skills are active in this scope yet."
                      : filter === "proposals"
                        ? "No pending AI proposals."
                        : filter === "retired"
                          ? "No retired skills."
                          : `No ${filterLabel(filter).toLowerCase()} skills yet.`}
                  </p>
                )
              ) : (
                <div>
                  {shownNewProposals.map((proposal) => (
                    <NewSkillProposalRow
                      key={proposal.id}
                      proposal={proposal}
                      products={products}
                      onReview={setReviewingProposal}
                    />
                  ))}
                  {shownSkills.map((skill) => (
                    <SkillRow
                      key={skill.name}
                      environmentId={environmentId}
                      skill={skill}
                      products={products}
                      resolved={resolvedMap.get(skill.name)}
                      selected={skill.name === openSkillName}
                      onOpen={openSkill}
                    />
                  ))}
                </div>
              )}
            </ScrollArea>
          )}
        </div>

        {isWorkspaceOpen ? (
          <PagePanel
            place={{ mode: "full", narrow, covers: true }}
            name={`$${openSkillName}`}
            areaLabel="Open skill"
            row={`[data-skill="${openSkillName}"]`}
            onClose={closeSkill}
          >
            <SkillWorkspace
              environmentId={environmentId}
              skillName={openSkillName}
              activeScope={scope}
              onBack={closeSkill}
            />
          </PagePanel>
        ) : null}
      </div>

      <NewSkillDialog
        open={creating}
        scope={scope}
        existingNames={existingNames}
        onClose={() => setCreating(false)}
        onCreated={openSkill}
      />

      <ImportSkillDialog
        open={importing}
        scope={scope}
        existingNames={existingNames}
        onClose={() => setImporting(false)}
        onCreated={openSkill}
      />

      <NewProposalReviewDialog
        proposal={reviewingProposal}
        onClose={() => setReviewingProposal(null)}
        onApproved={openSkill}
      />
    </>
  );
}
