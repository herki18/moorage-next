/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { FeatureGroup } from "@t3tools/client-runtime/moorage-work-shapes";
import { SearchIcon, XIcon } from "lucide-react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { ScrollArea } from "~/components/ui/scroll-area";
import { useSidebarVisibility } from "~/components/ui/sidebar";
import { itemKey } from "../panel/workItem";
import type { WorkRowView } from "../products/model";
import {
  filterWork,
  WORK_FILTERS,
  WorkFilterIcon,
  WorkFilterSelect,
  type WorkFilter,
  type WorkKind,
} from "../shared/workFilter";
import { WorkFiltersMenu } from "../shared/WorkFiltersMenu";
import { WorkGroupToggle, type WorkGroup } from "../shared/WorkGroupToggle";
import { WorkItemHead, WorkItemRow } from "../shared/WorkItemRow";
import { WorkSortMenu } from "../shared/WorkSortMenu";
import type { WorkSort, WorkSortKey } from "../shared/workSort";
import { PageSidebarChoices, PageSidebarSection } from "../sidebar/PageSidebar";

interface ListChoices {
  /** Every item of the Project or Product, finished ones too. */
  readonly rows: ReadonlyArray<WorkRowView>;
  readonly filter: WorkFilter;
  readonly query: string;
  /** The kinds shown; none shows every kind. */
  readonly kinds: ReadonlyArray<WorkKind>;
  readonly sort: WorkSort;
  readonly group: WorkGroup;
  readonly onFilter: (filter: WorkFilter) => void;
  readonly onQuery: (query: string) => void;
  readonly onKinds: (kinds: ReadonlyArray<WorkKind>) => void;
  readonly onSort: (key: WorkSortKey) => void;
  readonly onGroup: (group: WorkGroup) => void;
}

const severalProjects = (rows: ReadonlyArray<WorkRowView>) =>
  new Set(rows.map((row) => row.project.slug)).size > 1;

export function WorkSidebar({
  rows,
  filter,
  query,
  kinds,
  sort,
  group,
  onFilter,
  onQuery,
  onKinds,
  onSort,
  onGroup,
}: ListChoices) {
  return (
    <>
      <PageSidebarSection>
        <Input
          aria-label="Find work by number or title"
          placeholder="Find by number or title"
          value={query}
          onChange={(event) => onQuery(event.target.value)}
        />
      </PageSidebarSection>
      <PageSidebarChoices
        title="Show"
        value={filter}
        options={WORK_FILTERS.map(({ key, label }) => ({
          value: key,
          label,
          icon: <WorkFilterIcon filter={key} />,
          count: filterWork(rows, key, "", kinds).length,
        }))}
        onChange={onFilter}
      />
      <PageSidebarSection>
        <div className="flex flex-wrap items-center gap-2 px-2 pt-1">
          <WorkSortMenu sort={sort} onSort={onSort} showProject={severalProjects(rows)} />
          <WorkFiltersMenu kinds={kinds} onKinds={onKinds} />
          <WorkGroupToggle group={group} onGroup={onGroup} />
        </div>
      </PageSidebarSection>
    </>
  );
}

/** What the closed left side would say: which filter is on, and what was searched for. */
function ListBar({
  rows,
  filter,
  query,
  kinds,
  sort,
  group,
  onFilter,
  onQuery,
  onKinds,
  onSort,
  onGroup,
}: ListChoices) {
  return (
    <div className="shrink-0 border-b">
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        <div className="w-44">
          <WorkFilterSelect rows={rows} kinds={kinds} value={filter} onChange={onFilter} />
        </div>
        <WorkSortMenu sort={sort} onSort={onSort} showProject={severalProjects(rows)} />
        <WorkFiltersMenu kinds={kinds} onKinds={onKinds} size="sm" />
        <WorkGroupToggle group={group} onGroup={onGroup} size="sm" />
        {query.trim() ? (
          <Button
            size="sm"
            variant="ghost-muted"
            className="min-w-0 shrink"
            aria-label={`Clear the search for ${query.trim()}`}
            onClick={() => onQuery("")}
          >
            <SearchIcon />
            <span className="min-w-0 truncate">{query.trim()}</span>
            <XIcon />
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export function WorkMain({
  shown,
  groups,
  shownQuery,
  selected,
  onOpen,
  loading,
  error,
  ...choices
}: ListChoices & {
  /** The server's Work is not read yet: nothing is said about an empty list. */
  readonly loading: boolean;
  /** Why the Work could not be read. */
  readonly error: string | null;
  readonly shown: ReadonlyArray<WorkRowView>;
  /** The same rows under their Features, or null for one list. */
  readonly groups: ReadonlyArray<FeatureGroup> | null;
  /** The search these rows answer, which follows the one being typed. */
  readonly shownQuery: string;
  /** The open item, as `project:number`: two Projects can use the same number. */
  readonly selected: string | null;
  readonly onOpen: (row: WorkRowView) => void;
}) {
  const { rows, sort, onSort } = choices;
  const sidebarShown = useSidebarVisibility();
  const several = severalProjects(rows);
  const line = (row: WorkRowView, place?: "heading" | "under") => (
    <WorkItemRow
      key={itemKey(row)}
      row={row}
      place={place}
      selected={selected === itemKey(row)}
      showProject={several}
      showFeature={groups === null}
      onOpen={onOpen}
    />
  );
  return (
    <>
      {sidebarShown ? null : <ListBar {...choices} />}
      <ScrollArea className="min-h-0 flex-1">
        <div>
          {shown.length > 0 ? (
            <WorkItemHead
              showProject={several}
              showFeature={groups === null}
              sort={sort}
              onSort={onSort}
            />
          ) : null}
          {groups === null
            ? shown.map((row) => line(row))
            : groups.map(({ head, rows: under }) => (
                <section key={head === null ? "none" : itemKey(head)}>
                  {head === null ? (
                    <h3 className="flex h-10 items-center border-b px-4 text-sm font-semibold">
                      No Feature
                    </h3>
                  ) : (
                    line(head, "heading")
                  )}
                  {under.map((row) => line(row, "under"))}
                </section>
              ))}
        </div>
        {shown.length === 0 && !loading ? (
          <p className="px-4 py-6 text-center text-sm text-muted-foreground">
            {error && rows.length === 0
              ? error
              : rows.length === 0
                ? "No work yet."
                : shownQuery.trim()
                  ? "Nothing matches this search."
                  : "Nothing here now."}
          </p>
        ) : null}
      </ScrollArea>
    </>
  );
}
