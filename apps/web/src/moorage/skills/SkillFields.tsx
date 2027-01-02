import { skillModeLabel, skillScopeLabel } from "@t3tools/client-runtime/moorage-skills";
import {
  MOORAGE_SKILL_DESCRIPTION_MAX_LENGTH,
  MOORAGE_SKILL_NAME_MAX_LENGTH,
  MOORAGE_SKILL_NAME_PATTERN,
  type MoorageSkillActivationMode,
  type MoorageSkillScope,
} from "@t3tools/contracts/moorageSkills";
import { isReservedSkillName } from "@t3tools/shared/moorageSkillBundle";
import {
  listSkillsForAgents,
  skillDescriptionForAgents,
  type ListedSkill,
} from "@t3tools/shared/moorageSkillList";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { useId, type ReactNode } from "react";

import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Textarea } from "~/components/ui/textarea";
import type { MessageResolver } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import type { ProductEntry, WorkScope } from "../products/data";
import { useProducts } from "../products/store";

/** What ties an input to its label, and to the hint or problem under it. */
export interface FieldControl {
  readonly id: string;
  readonly "aria-describedby": string | undefined;
}

/** A labelled field, whose child spreads `control` on its input. */
export function Field({
  label,
  hint,
  problem,
  children,
}: {
  readonly label: string;
  readonly hint?: string | undefined;
  /** Shown in place of the hint. */
  readonly problem?: string | null | undefined;
  readonly children: (control: FieldControl) => ReactNode;
}) {
  const id = useId();
  const underId = `${id}-under`;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children({ id, "aria-describedby": problem || hint ? underId : undefined })}
      {problem ? (
        <p id={underId} role="alert" className="text-xs text-destructive-foreground">
          {problem}
        </p>
      ) : hint ? (
        <p id={underId} className="text-xs text-muted-foreground">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export function Problem({ text }: { readonly text: string | null }) {
  return text ? (
    <p role="alert" className="text-sm text-destructive-foreground">
      {text}
    </p>
  ) : null;
}

/** Why a new skill can't have this name, or null. */
export function skillNameProblem(
  name: string,
  taken: ReadonlySet<string>,
  resolve: MessageResolver,
): string | null {
  if (name === "") return null;
  if (!MOORAGE_SKILL_NAME_PATTERN.test(name))
    return resolve(msg("Use small letters, numbers and hyphens, such as release-checklist."));
  if (isReservedSkillName(name)) return resolve(msg("Windows does not allow this name."));
  return taken.has(name) ? resolve(msg`There already is a skill named ${{ name }}.`) : null;
}

export function SkillNameField({
  name,
  problem,
  onChange,
  autoFocus = false,
}: {
  readonly name: string;
  readonly problem: string | null;
  readonly onChange: (name: string) => void;
  readonly autoFocus?: boolean;
}) {
  const gt = useGT();
  return (
    <Field
      label={gt({ context: "a skill's name" })`Name`}
      problem={problem}
      hint={gt`In a message you write $moorage:${{ name: name || "name" }}.`}
    >
      {(control) => (
        <Input
          {...control}
          font="mono"
          autoFocus={autoFocus}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={problem !== null}
          maxLength={MOORAGE_SKILL_NAME_MAX_LENGTH}
          value={name}
          placeholder="release-checklist"
          onChange={(event) => onChange(event.target.value.toLowerCase())}
        />
      )}
    </Field>
  );
}

/** What is left of a long description where the list of skills is full. Nothing for a short one. */
export function DescriptionSeen({
  description,
  className,
}: {
  readonly description: string;
  readonly className?: string;
}) {
  const seen = skillDescriptionForAgents(description);
  if (seen === skillDescriptionForAgents(description, Infinity)) return null;
  return (
    <p className={cn("text-xs text-muted-foreground", className)}>
      <T>
        When many skills are on, agents other than Claude see only:{" "}
        <Var>
          <span className="text-foreground" dir="auto">
            {seen}
          </span>
        </Var>
      </T>
    </p>
  );
}

/** Names a Project's skills that do not fit in the list its agents get. */
export function SkillsWithoutDescription({
  skills,
  className,
}: {
  readonly skills: ReadonlyArray<ListedSkill>;
  readonly className?: string;
}) {
  const { left } = listSkillsForAgents(skills);
  if (left.length === 0) return null;
  return (
    <p className={cn("text-xs text-warning-foreground", className)}>
      <T>
        More skills are on here than fit in the list agents get. Agents other than Claude see at
        most the names of these: <Var>{left.join(", ")}</Var>
      </T>
    </p>
  );
}

export function SkillDescriptionField({
  description,
  onChange,
}: {
  readonly description: string;
  readonly onChange: (description: string) => void;
}) {
  const gt = useGT();
  return (
    <div className="flex flex-col gap-1.5">
      <Field
        label={gt`Description`}
        hint={gt`Agents read only this to decide whether to use the skill. It is kept in SKILL.md.`}
      >
        {(control) => (
          <Textarea
            {...control}
            rows={2}
            maxLength={MOORAGE_SKILL_DESCRIPTION_MAX_LENGTH}
            value={description}
            placeholder={gt`What it helps with, and when to use it`}
            onChange={(event) => onChange(event.target.value)}
          />
        )}
      </Field>
      <DescriptionSeen description={description} />
    </div>
  );
}

export const scopeOfPage = (page: WorkScope): MoorageSkillScope =>
  page.project
    ? { kind: "project", slug: page.project.slug }
    : page.product
      ? { kind: "product", slug: page.product.slug }
      : { kind: "shared" };

const keyOf = (scope: MoorageSkillScope) =>
  scope.kind === "shared" ? scope.kind : `${scope.kind}:${scope.slug}`;

export const sameScope = (left: MoorageSkillScope, right: MoorageSkillScope) =>
  keyOf(left) === keyOf(right);

/** A Product and its Project often have one name, so the Product says that it is all of it. */
function scopeChoiceLabel(
  scope: MoorageSkillScope,
  products: ReadonlyArray<ProductEntry>,
  resolve: MessageResolver,
): string {
  const label = skillScopeLabel(scope, products, resolve);
  return scope.kind === "product" ? resolve(msg`All of ${{ product: label }}`) : label;
}

/** Shared, a Product or a Project. */
export function SkillScopeSelect({
  control,
  label,
  scope,
  disabled = false,
  onChange,
}: {
  readonly control?: FieldControl;
  readonly label: string;
  readonly scope: MoorageSkillScope;
  readonly disabled?: boolean;
  readonly onChange: (scope: MoorageSkillScope) => void;
}) {
  const m = useMessages();
  const products = useProducts();
  const shared: MoorageSkillScope = { kind: "shared" };
  const groups = products.map((product) => ({
    product,
    scopes: [
      { kind: "product", slug: product.slug },
      ...product.projects.map(({ slug }) => ({ kind: "project", slug })),
    ] as ReadonlyArray<MoorageSkillScope>,
  }));
  const all = [shared, ...groups.flatMap(({ scopes }) => scopes)];
  return (
    <Select
      disabled={disabled}
      value={keyOf(scope)}
      onValueChange={(next) => {
        const chosen = all.find((candidate) => keyOf(candidate) === next);
        if (chosen) onChange(chosen);
      }}
    >
      <SelectTrigger {...control} size="sm" aria-label={label}>
        <SelectValue>{scopeChoiceLabel(scope, products, m)}</SelectValue>
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false}>
        <SelectItem value={keyOf(shared)}>{scopeChoiceLabel(shared, products, m)}</SelectItem>
        {groups.map(({ product, scopes }) => (
          <SelectGroup key={product.slug}>
            <SelectGroupLabel>{product.name}</SelectGroupLabel>
            {scopes.map((choice) => (
              <SelectItem key={keyOf(choice)} value={keyOf(choice)}>
                {scopeChoiceLabel(choice, products, m)}
              </SelectItem>
            ))}
          </SelectGroup>
        ))}
      </SelectPopup>
    </Select>
  );
}

const MODES: ReadonlyArray<MoorageSkillActivationMode> = ["listed", "on_request", "off"];
const MODE_HINTS: Record<MoorageSkillActivationMode, string> = {
  listed: msg("Agents see it and use it when it fits."),
  on_request: msg("Agents use it only when you name it."),
  off: msg("It is kept here, and no agent gets it."),
};

export function SkillModeSelect({
  control,
  label,
  mode,
  size = "sm",
  disabled = false,
  onChange,
}: {
  readonly control?: FieldControl;
  readonly label: string;
  readonly mode: MoorageSkillActivationMode;
  readonly size?: "xs" | "sm";
  readonly disabled?: boolean;
  readonly onChange: (mode: MoorageSkillActivationMode) => void;
}) {
  const m = useMessages();
  return (
    <Select
      disabled={disabled}
      value={mode}
      onValueChange={(next) => (next === null ? undefined : onChange(next))}
    >
      <SelectTrigger {...control} size={size} aria-label={label}>
        <SelectValue>{skillModeLabel(mode, m)}</SelectValue>
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false}>
        {MODES.map((choice) => (
          <SelectItem key={choice} value={choice}>
            {skillModeLabel(choice, m)}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

export interface SkillPlace {
  readonly scope: MoorageSkillScope;
  readonly mode: MoorageSkillActivationMode;
}

/** Whether agents get a new skill at once. */
export function SkillModeField({
  mode,
  onChange,
}: {
  readonly mode: MoorageSkillActivationMode;
  readonly onChange: (mode: MoorageSkillActivationMode) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const label = gt`For agents there`;
  return (
    <Field label={label} hint={m(MODE_HINTS[mode])}>
      {(control) => (
        <SkillModeSelect control={control} label={label} mode={mode} onChange={onChange} />
      )}
    </Field>
  );
}

/** Where a new skill belongs, and whether agents there get it at once. */
export function SkillPlaceFields({
  place: { scope, mode },
  onChange,
}: {
  readonly place: SkillPlace;
  readonly onChange: (place: SkillPlace) => void;
}) {
  const gt = useGT();
  const belongsTo = gt`Belongs to`;
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <Field
        label={belongsTo}
        hint={
          scope.kind === "shared"
            ? gt`Every product and project can use it.`
            : gt`It can be on only here.`
        }
      >
        {(control) => (
          <SkillScopeSelect
            control={control}
            label={belongsTo}
            scope={scope}
            onChange={(next) => onChange({ scope: next, mode })}
          />
        )}
      </Field>
      <SkillModeField mode={mode} onChange={(next) => onChange({ scope, mode: next })} />
    </div>
  );
}
