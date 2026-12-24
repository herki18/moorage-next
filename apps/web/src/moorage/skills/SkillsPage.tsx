import { skillStateOnPage } from "@t3tools/client-runtime/moorage-skills";
import type { MoorageSkillProposal } from "@t3tools/contracts/moorageSkills";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  ArchiveIcon,
  BookOpenIcon,
  BoxesIcon,
  CheckCircle2Icon,
  FolderGit2Icon,
  FolderSearchIcon,
  GlobeIcon,
  InboxIcon,
  LayersIcon,
  PlusIcon,
  SearchIcon,
  UploadIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";
import { useState } from "react";

import { GitHubIcon } from "~/components/Icons";
import { PageEmptyState } from "~/components/PageEmptyState";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { ScrollArea } from "~/components/ui/scroll-area";
import { useSidebarVisibility } from "~/components/ui/sidebar";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { PagePanel } from "../panel/PagePanel";
import type { WorkScope } from "../products/data";
import type { ProjectSearch } from "../products/projectSearch";
import { useProducts } from "../products/store";
import {
  BarButton,
  PageFilterSelect,
  PageFilterSidebar,
  PageInstead,
  PageStale,
} from "../shared/PageList";
import { PageSidebar, PageSidebarSection } from "../sidebar/PageSidebar";
import { AddFromGitHubDialog } from "./AddFromGitHubDialog";
import { useMayChangeSkills, useSkillsHome, useSkillsList, useSkillSuggestions } from "./data";
import { ImportSkillDialog } from "./ImportSkillDialog";
import { LocalSkillsDialog } from "./LocalSkillsDialog";
import { NewSkillDialog } from "./NewSkillDialog";
import { hasStoredSkillDraft } from "./skillDraft";
import { SkillsWithoutDescription } from "./SkillFields";
import { isOnPage } from "./skillPlaces";
import { SkillHead, SkillRow, SuggestedSkillRow } from "./SkillRow";
import { SkillWorkspace } from "./SkillWorkspace";
import { SuggestionDialog } from "./SuggestionReview";

type SkillsFilter = "all" | "on" | "suggestions" | "shared" | "product" | "project" | "retired";
type Adding = "new" | "import" | "github" | "local";

const FILTERS: ReadonlyArray<{
  readonly title: string;
  readonly items: ReadonlyArray<{
    readonly value: SkillsFilter;
    readonly label: string;
    readonly icon: LucideIcon;
    /** Shown where there are none. */
    readonly none: string;
  }>;
}> = [
  {
    title: msg("Skills"),
    items: [
      {
        value: "all",
        label: msg("All skills"),
        icon: LayersIcon,
        none: msg("No skills here yet."),
      },
      {
        value: "on",
        label: msg("On here"),
        icon: CheckCircle2Icon,
        none: msg("No skill is on here yet."),
      },
      {
        value: "suggestions",
        label: msg("Suggestions"),
        icon: InboxIcon,
        none: msg("No suggestions wait for you."),
      },
    ],
  },
  {
    title: msg("Belongs to"),
    items: [
      {
        value: "shared",
        label: msg("Every product"),
        icon: GlobeIcon,
        none: msg("No shared skills yet."),
      },
      {
        value: "product",
        label: msg("A product"),
        icon: BoxesIcon,
        none: msg("No skills of a product yet."),
      },
      {
        value: "project",
        label: msg("A project"),
        icon: FolderGit2Icon,
        none: msg("No skills of a project yet."),
      },
      {
        value: "retired",
        label: msg("Retired"),
        icon: ArchiveIcon,
        none: msg("No retired skills."),
      },
    ],
  },
];

export function SkillsPage({
  scope,
  address,
}: {
  readonly scope: WorkScope;
  readonly address: ProjectSearch;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const products = useProducts();
  const sidebarShown = useSidebarVisibility();
  const narrow = useMediaQuery("max-lg");
  const { home, environmentId, keepsSkills } = useSkillsHome();
  const list = useSkillsList();
  const suggested = useSkillSuggestions();
  const mayChange = useMayChangeSkills();
  const [filter, setFilter] = useState<SkillsFilter>("all");
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState<Adding | null>(null);
  const [reviewing, setReviewing] = useState<string | null>(null);

  const { skill: open } = address;
  const words = query.trim().toLowerCase();
  const rows = list.skills
    .filter((skill) => isOnPage(skill.scope, scope))
    .map((skill) => ({ skill, state: skillStateOnPage(skill, scope, products) }));
  const newOnes = suggested.suggestions.filter(
    (entry) => entry.isNew && isOnPage(entry.scope, scope),
  );

  const rowsOf = (one: SkillsFilter) =>
    rows.filter(({ skill, state }) => {
      if (one === "retired") return skill.retiredAt !== null;
      if (skill.retiredAt !== null) return false;
      if (one === "all") return true;
      if (one === "on") return state.mode !== "off" || state.projects > 0;
      if (one === "suggestions") return skill.pendingProposalCount > 0;
      return skill.scope.kind === one;
    });
  const newOnesOf = (one: SkillsFilter): ReadonlyArray<MoorageSkillProposal> =>
    one === "all" || one === "suggestions"
      ? newOnes
      : newOnes.filter((entry) => entry.scope.kind === one);
  const matches = (name: string, description: string) =>
    words === "" || name.includes(words) || description.toLowerCase().includes(words);
  const shown = rowsOf(filter).filter(({ skill }) => matches(skill.name, skill.description));
  const shownNew = newOnesOf(filter).filter((entry) => matches(entry.skillName, entry.description));

  const groups = FILTERS.map(({ title, items }) => ({
    title: m(title),
    items: items.map(({ value, label, icon }) => ({
      value,
      label: m(label),
      icon,
      count: rowsOf(value).length + newOnesOf(value).length,
    })),
  }));
  const none = FILTERS.flatMap(({ items }) => items).find(({ value }) => value === filter)?.none;

  const go = (skill: string | undefined) =>
    void navigate({
      to: "/products/$projectSlug",
      params: { projectSlug: scope.slug },
      search: { view: "skills", skill },
      replace: skill === undefined,
    });
  const close = () => go(undefined);
  const choose = (next: SkillsFilter) => {
    setFilter(next);
    if (open !== undefined) close();
  };

  if (home.state === "starting")
    return (
      <p role="status" className="p-6 text-sm text-muted-foreground">
        <T>Loading skills…</T>
      </p>
    );
  if (home.server === null || !keepsSkills || environmentId === null)
    return (
      <PageInstead
        title={gt`No skills on this server`}
        description={gt`Skills are kept by the server that keeps your products. Connect that one, or update it to the newest Moorage Next.`}
      />
    );

  const { connected, server } = home;
  const names = new Set<string>(list.skills.map((skill) => skill.name));
  const proposal = newOnes.find(({ id }) => id === reviewing) ?? null;
  /** A server from before that neither looks for skills on its disk nor hides an agent's own. */
  const isOlder = list.skills.some(({ replacesOwn }) => replacesOwn === undefined);
  const addSkill = {
    page: scope,
    onClose: () => setAdding(null),
    onOpenSkill: (name: string) => go(name),
  };
  const buttons = (
    <>
      {isOlder ? null : (
        <BarButton
          icon={FolderSearchIcon}
          label={gt`Skills you already have`}
          disabled={!connected}
          onClick={() => setAdding("local")}
        />
      )}
      <BarButton
        icon={GitHubIcon}
        label={gt`Add from GitHub`}
        disabled={!connected}
        onClick={() => setAdding("github")}
      />
      <BarButton
        icon={UploadIcon}
        label={gt({ context: "add a skill from files" })`Import`}
        disabled={!connected}
        onClick={() => setAdding("import")}
      />
      <BarButton
        primary
        icon={PlusIcon}
        label={gt`New skill`}
        disabled={!connected}
        onClick={() => setAdding("new")}
      />
    </>
  );

  return (
    <>
      <PageSidebar>
        <PageSidebarSection>
          <Input
            aria-label={gt`Find a skill by name or description`}
            placeholder={gt`Find a skill`}
            value={query}
            maxLength={200}
            onChange={(event) => setQuery(event.target.value)}
          />
        </PageSidebarSection>
        <PageFilterSidebar value={filter} groups={groups} onChange={choose} />
      </PageSidebar>

      <div className="relative flex min-h-0 flex-1">
        {/* Kept behind the open skill, so it comes back where it was left. */}
        <div
          {...workspaceAreaProps("products", 1, gt({ context: "the page's list" })`List`)}
          className={cn(
            "@container/bar flex min-h-0 min-w-0 flex-1 flex-col outline-none",
            open !== undefined && "invisible absolute inset-0",
          )}
        >
          {sidebarShown && !mayChange ? null : (
            <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2">
              {sidebarShown ? null : (
                <div className="max-w-52 min-w-36 flex-1">
                  <PageFilterSelect value={filter} groups={groups} onChange={choose} />
                </div>
              )}
              {!sidebarShown && query.trim() !== "" ? (
                <Button
                  size="sm"
                  variant="ghost-muted"
                  className="max-w-48 min-w-0"
                  aria-label={gt`Clear the search for ${{ query: query.trim() }}`}
                  onClick={() => setQuery("")}
                >
                  <SearchIcon />
                  <span className="min-w-0 truncate">{query.trim()}</span>
                  <XIcon />
                </Button>
              ) : null}
              {mayChange ? <div className="ms-auto flex gap-2">{buttons}</div> : null}
            </div>
          )}

          {connected || list.skills.length === 0 ? null : (
            <PageStale>
              <T>
                <Var>{server.label}</Var> is not connected. This is what was here last.
              </T>
            </PageStale>
          )}

          {connected && list.error !== null && list.skills.length > 0 ? (
            <PageStale onRetry={list.retry}>
              <T>
                This may be out of date: <Var>{list.error}</Var>
              </T>
            </PageStale>
          ) : null}

          {connected && list.error === null && suggested.error !== null ? (
            <PageStale onRetry={suggested.retry}>
              <T>
                The suggestions could not be read: <Var>{suggested.error}</Var>
              </T>
            </PageStale>
          ) : null}

          {list.skills.length === 0 && list.error !== null ? (
            <PageInstead title={gt`The skills could not be read`} description={list.error}>
              <Button size="sm" variant="outline" onClick={list.retry}>
                <T>Try again</T>
              </Button>
            </PageInstead>
          ) : list.loading ? (
            connected ? (
              <p role="status" className="p-6 text-sm text-muted-foreground">
                <T>Loading skills…</T>
              </p>
            ) : (
              <PageInstead
                title={gt`${{ server: server.label }} is not connected`}
                description={gt`Its skills show again when it is back.`}
              />
            )
          ) : (
            <ScrollArea className="min-h-0 flex-1">
              {shown.length + shownNew.length > 0 ? (
                <>
                  {scope.project === null ? null : (
                    <SkillsWithoutDescription
                      className="border-b px-4 py-2"
                      skills={rows
                        .filter(
                          ({ skill, state }) => skill.retiredAt === null && state.mode === "listed",
                        )
                        .map(({ skill, state }) => ({
                          name: skill.name,
                          description: skill.description,
                          rev: state.rev,
                          scope: skill.scope.kind,
                        }))}
                    />
                  )}
                  <SkillHead />
                  {shownNew.map((entry) => (
                    <SuggestedSkillRow
                      key={entry.id}
                      proposal={entry}
                      onOpen={({ id }) => setReviewing(id)}
                    />
                  ))}
                  {shown.map(({ skill, state }) => (
                    <SkillRow
                      key={skill.name}
                      skill={skill}
                      state={state}
                      drafted={hasStoredSkillDraft(environmentId, skill.name)}
                      selected={skill.name === open}
                      onOpen={go}
                    />
                  ))}
                </>
              ) : list.skills.length === 0 && newOnes.length === 0 && words === "" ? (
                <div className="px-6 py-16">
                  <PageEmptyState
                    icon={<BookOpenIcon />}
                    title={gt`No skills yet`}
                    description={gt`A skill teaches agents how you do something, such as a release. Keep it here once, and choose the products and projects whose agents get it.`}
                  >
                    {mayChange ? (
                      <div className="flex flex-wrap justify-center gap-2">{buttons}</div>
                    ) : null}
                  </PageEmptyState>
                </div>
              ) : (
                <p className="px-4 py-6 text-center text-sm text-muted-foreground">
                  {words !== "" ? (
                    <T>Nothing matches this search.</T>
                  ) : filter === "suggestions" && suggested.loading ? (
                    <T>Loading suggestions…</T>
                  ) : filter === "suggestions" && suggested.error !== null ? null : (
                    m(none ?? "")
                  )}
                </p>
              )}
            </ScrollArea>
          )}
        </div>

        {open === undefined ? null : (
          <PagePanel
            place={{ mode: "full", narrow, covers: true }}
            name={open}
            areaLabel={gt`Open skill`}
            row={`[data-skill="${CSS.escape(open)}"]`}
            onClose={close}
          >
            <SkillWorkspace
              environmentId={environmentId}
              skillName={open}
              activeScope={scope}
              onBack={close}
            />
          </PagePanel>
        )}
      </div>

      <NewSkillDialog open={adding === "new"} names={names} {...addSkill} />
      <ImportSkillDialog
        open={adding === "import"}
        names={names}
        hidesOwn={!isOlder}
        {...addSkill}
      />
      <AddFromGitHubDialog open={adding === "github"} {...addSkill} />
      <LocalSkillsDialog open={adding === "local"} server={server.label} {...addSkill} />
      <SuggestionDialog
        proposal={proposal}
        skill={list.skills.find(({ name }) => name === proposal?.skillName) ?? null}
        mayChange={mayChange && connected}
        onClose={() => setReviewing(null)}
        onApproved={({ name }) => {
          setReviewing(null);
          go(name);
        }}
      />
    </>
  );
}
