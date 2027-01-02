import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";

import { cn } from "~/lib/utils";
import {
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "~/components/WorkspaceBreadcrumb";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { ScopeItems } from "./Crumbs";
import { ALL_SCOPE } from "./data";
import { PageCrumb, useScopeNavigation, type MooragePage } from "./PageCrumb";
import { inScope, useProjectScope } from "./scope";
import { useLastScopeSlug, useScope } from "./store";

/**
 * `Product / Project / Page` at the start of a page's breadcrumb (Pull requests, Issues,
 * Workflows). It replaces the page's own title crumb, which becomes the page switcher.
 */
export function ScopeCrumbs({
  page,
  pageClassName,
  showPage = true,
  yieldsScope = false,
}: {
  readonly page: MooragePage;
  readonly pageClassName?: string;
  /** False where the page's title is a back link of its own (Workflows while editing). */
  readonly showPage?: boolean;
  /** A narrow bar that also holds the page's filters leaves Product and Project out. */
  readonly yieldsScope?: boolean;
}) {
  const nav = useScopeNavigation(page);
  const scope = useScope(useLastScopeSlug());
  return (
    <>
      <ScopeItems scope={scope} onPick={nav.switchProject} yields={yieldsScope} />
      {showPage ? (
        <WorkspaceBreadcrumbItem current className={cn("shrink-0", pageClassName)}>
          <h1 className="flex min-w-0">
            <PageCrumb
              page={page}
              onPick={(target) => nav.goToPage(target, scope?.slug ?? ALL_SCOPE)}
            />
          </h1>
        </WorkspaceBreadcrumbItem>
      ) : null}
    </>
  );
}

/**
 * The first crumbs of a thread's breadcrumb, `Product / Project / Threads / title`. Opening a thread
 * never changes the scope, so they stay what was chosen. On a phone the title needs the room, and
 * the crumbs are at the top of the thread list (see PhoneThreads).
 */
export function ThreadScopeCrumbs({ project }: { readonly project: EnvironmentProject | null }) {
  const nav = useScopeNavigation("threads", project);
  const scope = useScope(useLastScopeSlug());
  const phone = useMediaQuery("max-md");
  if (phone) return null;
  return (
    <>
      <ScopeItems scope={scope} onPick={nav.switchProject} />
      <WorkspaceBreadcrumbItem className="shrink-0">
        <PageCrumb
          page="threads"
          current={false}
          onPick={(target) => nav.goToPage(target, scope?.slug ?? ALL_SCOPE)}
        />
      </WorkspaceBreadcrumbItem>
      <WorkspaceBreadcrumbSeparator />
    </>
  );
}

/**
 * The project T3 Code's own crumb names after ours: a thread of another repository, like every
 * thread under All, says where it is. Null when the chosen scope already holds it.
 */
export function useProjectCrumb(project: EnvironmentProject | null) {
  const scope = useProjectScope();
  return scope !== null &&
    project !== null &&
    inScope(scope, { environmentId: project.environmentId, projectId: project.id })
    ? null
    : project;
}
