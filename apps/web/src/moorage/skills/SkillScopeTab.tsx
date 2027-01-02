import {
  newerSkill,
  newestSkillRevAt,
  resolveSkillInheritanceAt,
  skillPlaceAbove,
  skillScopeLabel,
  skillTargetLabel,
} from "@t3tools/client-runtime/moorage-skills";
import type {
  MoorageSkillActivationMode,
  MoorageSkillBindingTarget,
  MoorageSkillDetail,
  MoorageSkillRevisionSummary,
  MoorageSkillScope,
  MoorageSkillSummary,
} from "@t3tools/contracts/moorageSkills";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  BoxesIcon,
  FolderGit2Icon,
  GlobeIcon,
  PinIcon,
} from "lucide-react";
import { useState } from "react";

import { Alert, AlertDescription } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button, InlineButton } from "~/components/ui/button";
import { ScrollArea } from "~/components/ui/scroll-area";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { toastManager } from "~/components/ui/toast";
import { requestConfirmDialog } from "~/confirmDialog";
import { cn } from "~/lib/utils";
import type { ProductEntry, WorkScope } from "../products/data";
import { send, skillsEnvironment, useProducts } from "../products/store";
import { skillProblem } from "./data";
import { ReplaceOwnHint } from "./FoundSkills";
import { Problem, sameScope, SkillModeSelect, SkillScopeSelect } from "./SkillFields";

interface Row {
  readonly target: MoorageSkillBindingTarget;
  /** The Product a Project takes its setting from. */
  readonly product: string | null;
  readonly depth: number;
  readonly here: boolean;
}

/** Every place the skill can be on, with the page's own Product first. */
function rowsOf(
  scope: MoorageSkillScope,
  products: ReadonlyArray<ProductEntry>,
  page: WorkScope,
): ReadonlyArray<Row> {
  const inside = products.filter(({ slug, projects }) =>
    scope.kind === "shared"
      ? true
      : scope.kind === "product"
        ? slug === scope.slug
        : projects.some((project) => project.slug === scope.slug),
  );
  const first = scope.kind === "shared" ? 1 : 0;
  const rows = inside
    .toSorted(
      (left, right) =>
        Number(right.slug === page.product?.slug) - Number(left.slug === page.product?.slug),
    )
    .flatMap((product): ReadonlyArray<Row> => {
      const projects = product.projects
        .filter(({ slug }) => scope.kind !== "project" || slug === scope.slug)
        .map(({ slug }): Row => ({
          target: { kind: "project", slug },
          product: product.slug,
          depth: scope.kind === "project" ? 0 : first + 1,
          here: slug === page.project?.slug,
        }));
      return scope.kind === "project"
        ? projects
        : [
            {
              target: { kind: "product", slug: product.slug },
              product: null,
              depth: first,
              here: page.project === null && page.product?.slug === product.slug,
            },
            ...projects,
          ];
    });
  return scope.kind === "shared"
    ? [
        { target: { kind: "everywhere" }, product: null, depth: 0, here: page.product === null },
        ...rows,
      ]
    : rows;
}

/** Settings a move leaves behind: the server takes away every one outside the new place. */
function leftBehind(
  skill: MoorageSkillSummary,
  scope: MoorageSkillScope,
  products: ReadonlyArray<ProductEntry>,
) {
  if (scope.kind === "shared") return [];
  const projects =
    scope.kind === "project"
      ? [scope.slug]
      : (products.find((product) => product.slug === scope.slug)?.projects ?? []).map(
          (project) => project.slug,
        );
  return skill.bindings.filter(({ target }) =>
    target.kind === "everywhere"
      ? true
      : target.kind === "product"
        ? scope.kind !== "product" || target.slug !== scope.slug
        : !projects.includes(target.slug),
  );
}

const TARGET_ICON = { everywhere: GlobeIcon, product: BoxesIcon, project: FolderGit2Icon } as const;
const INDENT = ["", "ps-6", "ps-12"] as const;
const LATEST = 0;

function PlaceRow({
  row,
  skill,
  versions,
  disabled,
  onChange,
  onReset,
}: {
  readonly row: Row;
  readonly skill: MoorageSkillSummary;
  readonly versions: ReadonlyArray<MoorageSkillRevisionSummary>;
  readonly disabled: boolean;
  readonly onChange: (change: {
    readonly mode: MoorageSkillActivationMode;
    readonly pinnedRev: number | null;
    readonly expectedRevision: number | null;
  }) => void;
  readonly onReset: (expectedRevision: number) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const products = useProducts();
  const { target } = row;
  const Icon = TARGET_ICON[target.kind];
  const label = skillTargetLabel(target, products, m);
  const now = resolveSkillInheritanceAt({ skill, target, parentProductSlug: row.product });
  const own = now.explicitBinding;
  // Retiring keeps the setting, which counts again once the skill is back.
  const mode =
    own?.mode ?? skill.bindings.find(({ target: set }) => set === now.inheritedFrom)?.mode ?? "off";
  const pinned = now.pinnedRev ?? LATEST;
  const change = (next: MoorageSkillActivationMode, pinnedRev: number | null) =>
    onChange({ mode: next, pinnedRev, expectedRevision: own?.revision ?? null });
  const newest = newestSkillRevAt(skill, target);
  const above = skillPlaceAbove(skill, target, row.product);
  const version = (rev: number) =>
    rev === LATEST
      ? newest === skill.headRev
        ? gt`Newest version (${{ version: newest }})`
        : gt`Newest version (${{ version: newest }} for now)`
      : gt`Always version ${{ version: rev }}`;

  return (
    <div
      role="group"
      aria-label={label}
      className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5"
    >
      <div className={cn("flex min-w-48 flex-1 items-center gap-2.5", INDENT[row.depth])}>
        <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm font-medium" dir="auto">
              {label}
            </span>
            {row.here ? (
              <Badge size="sm" variant="secondary">
                <T context="the product or project the page shows">Here</T>
              </Badge>
            ) : null}
          </div>
          <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
            {own !== null
              ? gt`Set here`
              : now.inheritedFrom === null
                ? gt`Not set`
                : gt`As set for ${{ place: skillTargetLabel(now.inheritedFrom, products, m) }}`}
            {own === null || disabled ? null : (
              <InlineButton touchTarget="padded" onClick={() => onReset(own.revision)}>
                {above === null
                  ? gt`Remove setting`
                  : gt`Follow ${{ place: skillTargetLabel(above, products, m) }}`}
              </InlineButton>
            )}
          </p>
        </div>
      </div>

      {now.stalePin && mode !== "off" ? (
        <span className="flex items-center gap-1.5 text-xs text-warning-foreground">
          <PinIcon aria-hidden className="size-3.5" />
          {gt`Version ${{ version: skill.headRev }} is newer`}
        </span>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <div className="w-36">
          <SkillModeSelect
            size="xs"
            label={gt`State for ${{ place: label }}`}
            mode={mode}
            disabled={disabled}
            onChange={(next) => change(next, now.pinnedRev)}
          />
        </div>
        <div className="w-48">
          <Select
            disabled={disabled || mode === "off"}
            value={String(pinned)}
            onValueChange={(next) => {
              if (next !== null) change(mode, Number(next) === LATEST ? null : Number(next));
            }}
          >
            <SelectTrigger size="xs" aria-label={gt`Version for ${{ place: label }}`}>
              <SelectValue>{version(pinned)}</SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {[LATEST, ...versions.map(({ rev }) => rev)].map((rev) => (
                <SelectItem key={rev} value={String(rev)}>
                  {version(rev)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      </div>
    </div>
  );
}

/** Whom the skill belongs to, and where agents get it. */
export function SkillScopeTab({
  detail,
  activeScope,
  mayChange,
}: {
  readonly detail: MoorageSkillDetail;
  readonly activeScope: WorkScope;
  readonly mayChange: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const products = useProducts();
  const [chosen, setChosen] = useState<MoorageSkillScope | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  // The answer to a change is newer than what was read, until that is read again.
  const [answer, setAnswer] = useState<MoorageSkillSummary | null>(null);
  const skill = newerSkill(detail.skill, answer);
  const { name, revision } = skill;
  const retired = skill.retiredAt !== null;
  const locked = !mayChange || retired || busy;
  const scope = chosen ?? skill.scope;
  const moving = !sameScope(scope, skill.scope);
  const lost = moving ? leftBehind(skill, scope, products) : [];
  const newPlace = skillScopeLabel(scope, products, m);

  const move = async () => {
    setBusy(true);
    setProblem(null);
    const sent = await send(skillsEnvironment.setScope, {
      name,
      scope,
      expectedRevision: revision,
      ...(lost.length > 0 ? { resetBlocking: true } : {}),
    });
    setBusy(false);
    if ("problem" in sent) return setProblem(skillProblem(sent, m));
    setAnswer(sent.value);
    setChosen(null);
    toastManager.add({
      type: "success",
      title:
        scope.kind === "shared"
          ? gt`${{ name }} is shared now`
          : gt`${{ name }} now belongs to ${{ place: newPlace }}`,
    });
  };
  const toggleRetired = async () => {
    if (!retired) {
      const question = gt`Retire ${{ name }}?
No agent gets it any more. Its versions and settings stay, and you can bring it back.`;
      const sure = await (requestConfirmDialog(question, { variant: "destructive" }) ??
        window.confirm(question));
      if (!sure) return;
    }
    setBusy(true);
    const command = retired ? skillsEnvironment.unretire : skillsEnvironment.retire;
    const sent = await send(command, { name, expectedRevision: revision });
    if ("value" in sent) setAnswer(sent.value);
    setBusy(false);
    toastManager.add(
      "problem" in sent
        ? {
            type: "error",
            title: retired ? gt`Could not bring it back` : gt`Could not retire it`,
            description: skillProblem(sent, m),
          }
        : {
            type: "success",
            title: retired ? gt`${{ name }} is back` : gt`Retired ${{ name }}`,
          },
    );
  };
  const change = async (
    sending: Promise<
      | { readonly value: MoorageSkillSummary }
      | { readonly problem: string; readonly error?: unknown }
    >,
  ) => {
    setBusy(true);
    const sent = await sending;
    setBusy(false);
    if ("value" in sent) setAnswer(sent.value);
    else
      toastManager.add({
        type: "error",
        title: gt`The setting was not kept`,
        description: skillProblem(sent, m),
      });
  };

  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="mx-auto flex max-w-4xl flex-col gap-8 p-5">
        <section aria-labelledby="skill-belongs" className="flex flex-col gap-3">
          <div>
            <h2 id="skill-belongs" className="text-sm font-semibold">
              <T>Belongs to</T>
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              <T>
                A shared skill can be on in any product. One of a product or a project can be on
                only there.
              </T>
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-56 flex-1 sm:max-w-80">
              <SkillScopeSelect
                label={gt`Belongs to`}
                scope={scope}
                disabled={locked}
                onChange={(next) => {
                  setChosen(sameScope(next, skill.scope) ? null : next);
                  setProblem(null);
                }}
              />
            </div>
            {moving ? (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => {
                    setChosen(null);
                    setProblem(null);
                  }}
                >
                  <T>Cancel</T>
                </Button>
                <Button size="sm" disabled={locked} onClick={() => void move()}>
                  {scope.kind === "shared" ? gt`Share it` : gt`Move to ${{ place: newPlace }}`}
                </Button>
              </>
            ) : null}
          </div>
          {lost.length > 0 ? (
            <Alert variant="warning" size="compact">
              <AlertDescription>
                <p>
                  <T>
                    Outside <Var>{newPlace}</Var>, agents no longer get it. What is set for{" "}
                    <Var>
                      {lost.map(({ target }) => skillTargetLabel(target, products, m)).join(", ")}
                    </Var>{" "}
                    is removed.
                  </T>
                </p>
              </AlertDescription>
            </Alert>
          ) : null}
          <Problem text={problem} />
        </section>

        <section aria-labelledby="skill-places" className="flex flex-col gap-3">
          <div>
            <h2 id="skill-places" className="text-sm font-semibold">
              <T>Where it is on</T>
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              <T>
                On: agents see it and use it when it fits. On request: only when you name it. A
                project follows its product, and a product follows Everywhere, until you set
                something else there.
              </T>
            </p>
          </div>
          <div className="divide-y rounded-lg border bg-card">
            {rowsOf(skill.scope, products, activeScope).map((row) => (
              <PlaceRow
                key={`${row.target.kind}:${"slug" in row.target ? row.target.slug : ""}`}
                row={row}
                skill={skill}
                versions={detail.revisions}
                disabled={locked}
                onChange={(setting) =>
                  void change(
                    send(skillsEnvironment.setBinding, { name, target: row.target, ...setting }),
                  )
                }
                onReset={(expectedRevision) =>
                  void change(
                    send(skillsEnvironment.resetBinding, {
                      name,
                      target: row.target,
                      expectedRevision,
                    }),
                  )
                }
              />
            ))}
          </div>
        </section>

        {skill.replacesOwn === undefined ? null : (
          <section
            aria-labelledby="skill-replaces-own"
            className="flex items-start justify-between gap-4"
          >
            <div>
              <h2 id="skill-replaces-own" className="text-sm font-semibold">
                <T>Hide agents' own skill with this name</T>
              </h2>
              <p className="mt-0.5 text-xs text-muted-foreground">
                <ReplaceOwnHint />
              </p>
            </div>
            <Switch
              aria-labelledby="skill-replaces-own"
              checked={skill.replacesOwn}
              disabled={locked}
              onCheckedChange={(replacesOwn) =>
                void change(
                  send(skillsEnvironment.setReplacesOwn, {
                    name,
                    replacesOwn,
                    expectedRevision: revision,
                  }),
                )
              }
            />
          </section>
        )}

        <section
          aria-label={gt`Retire`}
          className="flex flex-wrap items-center justify-between gap-3 border-t pt-4"
        >
          <p className="text-xs text-muted-foreground">
            {retired ? (
              <T>This skill is retired: no agent gets it. Bring it back to change or use it.</T>
            ) : (
              <T>A retired skill goes to no agent. Its versions stay.</T>
            )}
          </p>
          {mayChange ? (
            <Button
              size="sm"
              variant={retired ? "outline" : "destructive-outline"}
              disabled={busy}
              onClick={() => void toggleRetired()}
            >
              {retired ? <ArchiveRestoreIcon /> : <ArchiveIcon />}
              {retired ? gt`Bring back` : gt({ context: "take a skill out of use" })`Retire`}
            </Button>
          ) : null}
        </section>
      </div>
    </ScrollArea>
  );
}
