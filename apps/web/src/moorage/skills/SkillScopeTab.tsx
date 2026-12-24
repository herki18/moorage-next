/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { resolveSkillInheritanceAt } from "@t3tools/client-runtime/moorage-skills";
import type {
  MoorageSkillActivationMode,
  MoorageSkillBindingTarget,
  MoorageSkillDetail,
  MoorageSkillScope,
} from "@t3tools/contracts/moorageSkills";
import {
  AlertTriangleIcon,
  ArchiveIcon,
  ArchiveRestoreIcon,
  BoxesIcon,
  FolderGit2Icon,
  GlobeIcon,
  PinIcon,
  RotateCcwIcon,
} from "lucide-react";
import { useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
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
import { toastManager } from "~/components/ui/toast";
import { requestConfirmDialog } from "~/confirmDialog";
import type { ProductEntry, ProjectEntry, WorkScope } from "../products/data";
import { useProducts } from "../products/store";
import {
  formatSkillError,
  formatSkillScope,
  formatSkillTarget,
  resetSkillBinding,
  retireSkill,
  setSkillBinding,
  setSkillScope,
  unretireSkill,
} from "./data";

function scopeToKey(scope: MoorageSkillScope): string {
  if (scope.kind === "shared") return "shared";
  return `${scope.kind}:${scope.slug}`;
}

function keyToScope(key: string): MoorageSkillScope {
  if (key.startsWith("product:")) return { kind: "product", slug: key.slice("product:".length) };
  if (key.startsWith("project:")) return { kind: "project", slug: key.slice("project:".length) };
  return { kind: "shared" };
}

function targetKey(target: MoorageSkillBindingTarget): string {
  return target.kind === "everywhere" ? "everywhere" : `${target.kind}:${target.slug}`;
}

function targetFitsOwnership(
  target: MoorageSkillBindingTarget,
  scope: MoorageSkillScope,
  projectToProduct: ReadonlyMap<string, string>,
): boolean {
  if (scope.kind === "shared") return true;
  if (scope.kind === "product") {
    if (target.kind === "everywhere") return false;
    if (target.kind === "product") return target.slug === scope.slug;
    return projectToProduct.get(target.slug) === scope.slug;
  }
  return target.kind === "project" && target.slug === scope.slug;
}

const MODE_LABELS: Record<MoorageSkillActivationMode, string> = {
  listed: "Listed",
  on_request: "On request",
  off: "Off",
};

interface HierarchyRow {
  readonly target: MoorageSkillBindingTarget;
  readonly label: string;
  readonly sublabel: string | null;
  readonly parentProductSlug: string | null;
  readonly indent: 0 | 1 | 2;
  readonly isCurrentContext: boolean;
}

function buildHierarchyRows(
  scope: MoorageSkillScope,
  products: ReadonlyArray<ProductEntry>,
  activeScope: WorkScope,
): ReadonlyArray<HierarchyRow> {
  const rows: Array<HierarchyRow> = [];

  if (scope.kind === "shared") {
    rows.push({
      target: { kind: "everywhere" },
      label: "Everywhere",
      sublabel: "Default for all products and projects",
      parentProductSlug: null,
      indent: 0,
      isCurrentContext: activeScope.product === null,
    });
    const sortedProducts = [...products].toSorted((left, right) => {
      const leftActive = activeScope.product?.slug === left.slug ? 0 : 1;
      const rightActive = activeScope.product?.slug === right.slug ? 0 : 1;
      return leftActive - rightActive || left.name.localeCompare(right.name);
    });
    for (const product of sortedProducts) {
      rows.push({
        target: { kind: "product", slug: product.slug },
        label: product.name,
        sublabel: "Product",
        parentProductSlug: null,
        indent: 1,
        isCurrentContext:
          activeScope.product?.slug === product.slug && activeScope.project === null,
      });
      for (const project of product.projects) {
        rows.push({
          target: { kind: "project", slug: project.slug },
          label: project.name,
          sublabel: "Project",
          parentProductSlug: product.slug,
          indent: 2,
          isCurrentContext: activeScope.project?.slug === project.slug,
        });
      }
    }
    return rows;
  }

  if (scope.kind === "product") {
    const product = products.find((entry) => entry.slug === scope.slug);
    rows.push({
      target: { kind: "product", slug: scope.slug },
      label: product?.name ?? scope.slug,
      sublabel: "Product default",
      parentProductSlug: null,
      indent: 0,
      isCurrentContext: activeScope.product?.slug === scope.slug && activeScope.project === null,
    });
    for (const project of product?.projects ?? []) {
      rows.push({
        target: { kind: "project", slug: project.slug },
        label: project.name,
        sublabel: "Project",
        parentProductSlug: scope.slug,
        indent: 1,
        isCurrentContext: activeScope.project?.slug === project.slug,
      });
    }
    return rows;
  }

  let foundProject: ProjectEntry | undefined;
  let parentProductSlug: string | null = null;
  for (const product of products) {
    const match = product.projects.find((entry) => entry.slug === scope.slug);
    if (match) {
      foundProject = match;
      parentProductSlug = product.slug;
      break;
    }
  }
  rows.push({
    target: { kind: "project", slug: scope.slug },
    label: foundProject?.name ?? scope.slug,
    sublabel: "Project",
    parentProductSlug,
    indent: 0,
    isCurrentContext: activeScope.project?.slug === scope.slug,
  });
  return rows;
}

export function SkillScopeTab({
  detail,
  activeScope,
  mayChange,
}: {
  readonly detail: MoorageSkillDetail;
  readonly activeScope: WorkScope;
  readonly mayChange: boolean;
}) {
  const { skill, revisions } = detail;
  const products = useProducts();
  const retired = skill.retiredAt !== null;

  const currentScopeKey = scopeToKey(skill.scope);
  const [pendingScopeKey, setPendingScopeKey] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [ownershipProblem, setOwnershipProblem] = useState<string | null>(null);

  const chosenScopeKey = pendingScopeKey ?? currentScopeKey;
  const chosenScope = keyToScope(chosenScopeKey);
  const scopeChanged = chosenScopeKey !== currentScopeKey;

  const projectToProduct = new Map<string, string>();
  for (const product of products) {
    for (const project of product.projects) {
      projectToProduct.set(project.slug, product.slug);
    }
  }

  const blockingBindings = scopeChanged
    ? skill.bindings.filter(
        (binding) => !targetFitsOwnership(binding.target, chosenScope, projectToProduct),
      )
    : [];

  const hierarchyRows = buildHierarchyRows(skill.scope, products, activeScope);

  const saveOwnership = async () => {
    if (!scopeChanged || busyKey !== null) return;
    setBusyKey("scope");
    setOwnershipProblem(null);
    const sent = await setSkillScope({
      name: skill.name,
      scope: chosenScope,
      expectedRevision: skill.revision,
    });
    setBusyKey(null);
    if ("problem" in sent) {
      setOwnershipProblem(formatSkillError(sent.error, sent.problem, products));
      return;
    }
    setPendingScopeKey(null);
    toastManager.add({
      type: "success",
      title: `Moved $${skill.name} to ${formatSkillScope(chosenScope, products)}`,
    });
  };

  const resetBlockingAndSaveOwnership = async () => {
    if (busyKey !== null || blockingBindings.length === 0) return;
    setBusyKey("scope");
    setOwnershipProblem(null);
    let latestRevision = skill.revision;
    for (const binding of blockingBindings) {
      const cleared = await resetSkillBinding({
        name: skill.name,
        target: binding.target,
        expectedRevision: binding.revision,
      });
      if ("problem" in cleared) {
        setBusyKey(null);
        setOwnershipProblem(formatSkillError(cleared.error, cleared.problem, products));
        return;
      }
      latestRevision = cleared.value.skill.revision;
    }
    const moved = await setSkillScope({
      name: skill.name,
      scope: chosenScope,
      expectedRevision: latestRevision,
    });
    setBusyKey(null);
    if ("problem" in moved) {
      setOwnershipProblem(formatSkillError(moved.error, moved.problem, products));
      return;
    }
    setPendingScopeKey(null);
    toastManager.add({
      type: "success",
      title: `Moved $${skill.name} to ${formatSkillScope(chosenScope, products)}`,
    });
  };

  const handleToggleRetire = async () => {
    if (busyKey !== null) return;
    if (!retired) {
      const question = `Retire $${skill.name}?\nIt stops resolving in every project and marks any pinned bindings as broken until you unretire it.`;
      const sure = await (requestConfirmDialog(question, { variant: "destructive" }) ??
        window.confirm(question));
      if (!sure) return;
    }
    setBusyKey("lifecycle");
    const sent = retired
      ? await unretireSkill({ name: skill.name, expectedRevision: skill.revision })
      : await retireSkill({ name: skill.name, expectedRevision: skill.revision });
    setBusyKey(null);
    if ("problem" in sent) {
      toastManager.add({
        type: "error",
        title: retired ? "Could not unretire skill" : "Could not retire skill",
        description: formatSkillError(sent.error, sent.problem, products),
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: retired ? `Unretired $${skill.name}` : `Retired $${skill.name}`,
    });
  };

  const handleBindingChange = async (
    target: MoorageSkillBindingTarget,
    mode: MoorageSkillActivationMode,
    pinnedRev: number | null,
    expectedRevision: number | undefined,
  ) => {
    const key = targetKey(target);
    setBusyKey(key);
    const sent = await setSkillBinding({
      name: skill.name,
      target,
      mode,
      pinnedRev,
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
    });
    setBusyKey(null);
    if ("problem" in sent) {
      toastManager.add({
        type: "error",
        title: "Could not update binding",
        description: formatSkillError(sent.error, sent.problem, products),
      });
    }
  };

  const handleBindingReset = async (
    target: MoorageSkillBindingTarget,
    expectedRevision: number,
  ) => {
    const key = targetKey(target);
    setBusyKey(key);
    const sent = await resetSkillBinding({
      name: skill.name,
      target,
      expectedRevision,
    });
    setBusyKey(null);
    if ("problem" in sent) {
      toastManager.add({
        type: "error",
        title: "Could not reset binding",
        description: formatSkillError(sent.error, sent.problem, products),
      });
    }
  };

  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="mx-auto flex max-w-4xl flex-col gap-6 p-5">
        <section aria-labelledby="skill-ownership-heading" className="flex flex-col gap-3">
          <div>
            <h2 id="skill-ownership-heading" className="text-sm font-semibold">
              Ownership
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Determines where this skill can be bound and promoted or demoted across tiers.
            </p>
          </div>

          <div className="flex flex-col gap-3 rounded-lg border bg-card p-4">
            <div className="flex flex-wrap items-center gap-3">
              <div className="min-w-56 flex-1">
                <Select
                  disabled={!mayChange || retired || busyKey !== null}
                  value={chosenScopeKey}
                  onValueChange={(next) => {
                    if (next === null) return;
                    setPendingScopeKey(next === currentScopeKey ? null : next);
                    setOwnershipProblem(null);
                  }}
                >
                  <SelectTrigger size="sm" aria-label="Ownership scope">
                    <SelectValue>{formatSkillScope(chosenScope, products)}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup alignItemWithTrigger={false}>
                    <SelectItem value="shared">Shared (all products)</SelectItem>
                    {products.map((product) => (
                      <SelectGroup key={product.slug}>
                        <SelectGroupLabel>{product.name}</SelectGroupLabel>
                        <SelectItem value={`product:${product.slug}`}>
                          Product · {product.name}
                        </SelectItem>
                        {product.projects.map((project) => (
                          <SelectItem key={project.slug} value={`project:${project.slug}`}>
                            Project · {project.name}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    ))}
                  </SelectPopup>
                </Select>
              </div>

              {scopeChanged && blockingBindings.length === 0 ? (
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busyKey !== null}
                    onClick={() => {
                      setPendingScopeKey(null);
                      setOwnershipProblem(null);
                    }}
                  >
                    Cancel
                  </Button>
                  <Button
                    size="sm"
                    disabled={busyKey !== null}
                    onClick={() => void saveOwnership()}
                  >
                    {busyKey === "scope" ? "Saving…" : "Save ownership"}
                  </Button>
                </div>
              ) : null}
            </div>

            {blockingBindings.length > 0 ? (
              <div
                role="alert"
                className="flex flex-col gap-2 rounded-md border border-warning/30 bg-warning-surface p-3 text-xs"
              >
                <p className="font-medium text-warning-foreground">
                  Demoting to {formatSkillScope(chosenScope, products)} requires clearing{" "}
                  {blockingBindings.length} higher{" "}
                  {blockingBindings.length === 1 ? "binding" : "bindings"}:{" "}
                  {blockingBindings
                    .map((binding) => formatSkillTarget(binding.target, products))
                    .join(", ")}
                  .
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="xs"
                    variant="warning-outline"
                    disabled={busyKey !== null}
                    onClick={() => void resetBlockingAndSaveOwnership()}
                  >
                    {busyKey === "scope" ? "Updating…" : "Clear higher bindings & move"}
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busyKey !== null}
                    onClick={() => setPendingScopeKey(null)}
                  >
                    Cancel
                  </Button>
                </div>
              </div>
            ) : null}

            {ownershipProblem ? (
              <p role="alert" className="text-xs text-destructive-foreground">
                {ownershipProblem}
              </p>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
              <div className="text-xs text-muted-foreground">
                {retired
                  ? "This skill is retired and inactive everywhere. Unretire it to edit or re-enable."
                  : "Retiring disables this skill without deleting its revision history."}
              </div>
              {mayChange ? (
                <Button
                  size="sm"
                  variant={retired ? "outline" : "destructive-outline"}
                  disabled={busyKey !== null}
                  onClick={() => void handleToggleRetire()}
                >
                  {retired ? <ArchiveRestoreIcon /> : <ArchiveIcon />}
                  {busyKey === "lifecycle"
                    ? retired
                      ? "Unretiring…"
                      : "Retiring…"
                    : retired
                      ? "Unretire skill"
                      : "Retire skill"}
                </Button>
              ) : null}
            </div>
          </div>
        </section>

        <section aria-labelledby="skill-bindings-heading" className="flex flex-col gap-3">
          <div>
            <h2 id="skill-bindings-heading" className="text-sm font-semibold">
              Bindings &amp; Pins
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Control where agents see <span className="font-mono">${skill.name}</span> and whether
              each tier follows the latest revision (v{skill.headRev}) or stays pinned.
            </p>
          </div>

          <div className="overflow-hidden rounded-lg border bg-card divide-y">
            {hierarchyRows.map((row) => {
              const decision = resolveSkillInheritanceAt({
                skill,
                target: row.target,
                parentProductSlug: row.parentProductSlug,
              });
              const rowKey = targetKey(row.target);
              const rowBusy = busyKey === rowKey;
              const effectiveMode = decision.mode;
              const explicit = decision.explicitBinding;
              const modeSelectValue = effectiveMode ?? "unbound";
              const pinSelectValue =
                decision.pinnedRev === null ? "latest" : String(decision.pinnedRev);
              const canReset = explicit !== null;
              const hasParentLayer = row.target.kind !== "everywhere" && row.indent > 0;

              return (
                <div
                  key={rowKey}
                  className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div
                    className={
                      row.indent === 2
                        ? "flex min-w-0 flex-1 items-center gap-2.5 pl-8"
                        : row.indent === 1
                          ? "flex min-w-0 flex-1 items-center gap-2.5 pl-4"
                          : "flex min-w-0 flex-1 items-center gap-2.5"
                    }
                  >
                    {row.target.kind === "everywhere" ? (
                      <GlobeIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                    ) : row.target.kind === "product" ? (
                      <BoxesIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                    ) : (
                      <FolderGit2Icon
                        aria-hidden
                        className="size-4 shrink-0 text-muted-foreground"
                      />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-sm font-medium text-foreground">
                          {row.label}
                        </span>
                        {row.isCurrentContext ? (
                          <Badge size="sm" variant="secondary">
                            Here
                          </Badge>
                        ) : null}
                        {decision.brokenPin ? (
                          <Badge size="sm" variant="error">
                            <AlertTriangleIcon />
                            Broken pin · v{decision.pinnedRev}
                          </Badge>
                        ) : decision.stalePin ? (
                          <Badge size="sm" variant="warning">
                            <PinIcon />
                            Stale pin · v{decision.pinnedRev} behind v{skill.headRev}
                          </Badge>
                        ) : null}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                        <span>
                          {effectiveMode === null ? "Not bound" : MODE_LABELS[effectiveMode]}
                        </span>
                        <span>·</span>
                        <span>
                          {decision.inheritedFrom !== null
                            ? `from ${formatSkillTarget(decision.inheritedFrom, products)}`
                            : explicit !== null
                              ? "explicit"
                              : "inherited off"}
                        </span>
                        {effectiveMode !== null && effectiveMode !== "off" ? (
                          <>
                            <span>·</span>
                            <span className="tabular-nums">
                              {decision.pinnedRev === null
                                ? `latest (v${skill.headRev})`
                                : `pinned v${decision.pinnedRev}`}
                            </span>
                          </>
                        ) : null}
                      </div>
                    </div>
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    {decision.stalePin && explicit !== null && mayChange && !retired ? (
                      <Button
                        size="xs"
                        variant="warning-outline"
                        disabled={rowBusy}
                        onClick={() =>
                          void handleBindingChange(
                            row.target,
                            explicit.mode,
                            null,
                            explicit.revision,
                          )
                        }
                      >
                        Follow latest
                      </Button>
                    ) : null}

                    <div className="min-w-36">
                      <Select
                        disabled={!mayChange || retired || rowBusy}
                        value={modeSelectValue}
                        onValueChange={(next) => {
                          if (next === null || next === "unbound") return;
                          const nextMode = next as MoorageSkillActivationMode;
                          void handleBindingChange(
                            row.target,
                            nextMode,
                            explicit?.pinnedRev ?? decision.pinnedRev,
                            explicit?.revision,
                          );
                        }}
                      >
                        <SelectTrigger size="xs" aria-label={`Activation mode for ${row.label}`}>
                          <SelectValue>
                            {modeSelectValue === "unbound"
                              ? "Not bound"
                              : MODE_LABELS[modeSelectValue as MoorageSkillActivationMode]}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup alignItemWithTrigger={false}>
                          <SelectItem value="listed">Listed</SelectItem>
                          <SelectItem value="on_request">On request</SelectItem>
                          <SelectItem value="off">Off</SelectItem>
                        </SelectPopup>
                      </Select>
                    </div>

                    <div className="min-w-36">
                      <Select
                        disabled={
                          !mayChange ||
                          retired ||
                          rowBusy ||
                          effectiveMode === null ||
                          effectiveMode === "off"
                        }
                        value={pinSelectValue}
                        onValueChange={(next) => {
                          if (next === null) return;
                          const pinnedRev = next === "latest" ? null : Number(next);
                          const mode = explicit?.mode ?? effectiveMode ?? "listed";
                          void handleBindingChange(row.target, mode, pinnedRev, explicit?.revision);
                        }}
                      >
                        <SelectTrigger size="xs" aria-label={`Version pin for ${row.label}`}>
                          <SelectValue>
                            {pinSelectValue === "latest"
                              ? `Latest (v${skill.headRev})`
                              : `Pinned v${pinSelectValue}`}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup alignItemWithTrigger={false}>
                          <SelectItem value="latest">Latest (v{skill.headRev})</SelectItem>
                          {revisions.map((rev) => (
                            <SelectItem key={rev.rev} value={String(rev.rev)}>
                              Pinned v{rev.rev}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </div>

                    {canReset && mayChange && !retired ? (
                      <Button
                        size="xs"
                        variant="ghost-muted"
                        disabled={rowBusy}
                        onClick={() => void handleBindingReset(row.target, explicit.revision)}
                      >
                        <RotateCcwIcon />
                        {hasParentLayer ? "Reset to inherited" : "Clear"}
                      </Button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      </div>
    </ScrollArea>
  );
}
