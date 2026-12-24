import { UnplugIcon, type LucideIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import type { ComponentType, ReactNode } from "react";

import { PageEmptyState } from "~/components/PageEmptyState";
import { Button } from "~/components/ui/button";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { useCutTooltip } from "../sidebar/cutTooltip";
import { PageSidebarChoices } from "../sidebar/PageSidebar";

export interface PageFilter<Value extends string> {
  readonly value: Value;
  readonly label: string;
  readonly icon: LucideIcon;
  readonly count: number;
}

export interface PageFilterGroup<Value extends string> {
  readonly title: string;
  readonly items: ReadonlyArray<PageFilter<Value>>;
}

interface PageFiltersProps<Value extends string> {
  readonly value: Value;
  readonly groups: ReadonlyArray<PageFilterGroup<Value>>;
  readonly onChange: (value: Value) => void;
}

/** A list's filters in the page's left side. */
export function PageFilterSidebar<Value extends string>({
  value,
  groups,
  onChange,
}: PageFiltersProps<Value>) {
  return groups.map(({ title, items }) => (
    <PageSidebarChoices<Value>
      key={title}
      title={title}
      value={value}
      options={items.map(({ icon: Icon, ...item }) => ({
        ...item,
        icon: <Icon aria-hidden className="size-4 shrink-0" />,
      }))}
      onChange={onChange}
    />
  ));
}

function Choice<Value extends string>({
  item: { icon: Icon, label, count },
}: {
  readonly item: PageFilter<Value>;
}) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <Icon aria-hidden className="size-4 shrink-0" />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{count}</span>
    </span>
  );
}

/** The same filters as one control, where the left side is closed. */
export function PageFilterSelect<Value extends string>({
  value,
  groups,
  onChange,
}: PageFiltersProps<Value>) {
  const gt = useGT();
  const chosen = groups.flatMap(({ items }) => items).find((item) => item.value === value);
  return (
    <Select value={value} onValueChange={(next) => (next === null ? undefined : onChange(next))}>
      <SelectTrigger size="sm" aria-label={gt({ context: "which entries a list shows" })`Show`}>
        <SelectValue>{chosen ? <Choice item={chosen} /> : null}</SelectValue>
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false}>
        {groups.map(({ title, items }) => (
          <SelectGroup key={title}>
            <SelectGroupLabel>{title}</SelectGroupLabel>
            {items.map((item) => (
              <SelectItem key={item.value} value={item.value} hideIndicator>
                <Choice item={item} />
              </SelectItem>
            ))}
          </SelectGroup>
        ))}
      </SelectPopup>
    </Select>
  );
}

/** A button of the bar over a list, which keeps only its icon where there is no room for its words. */
export function BarButton({
  icon: Icon,
  label,
  onClick,
  primary = false,
  disabled = false,
}: {
  readonly icon: ComponentType;
  readonly label: string;
  readonly onClick: () => void;
  readonly primary?: boolean;
  readonly disabled?: boolean;
}) {
  const tooltip = useCutTooltip(label, "bottom");
  return (
    <Button
      size="sm"
      variant={primary ? "default" : "outline"}
      disabled={disabled}
      onClick={onClick}
      {...tooltip}
    >
      <Icon />
      <span data-cut-name className="@max-xl/bar:sr-only">
        {label}
      </span>
    </Button>
  );
}

/** The whole page has nothing to list, and why. */
export function PageInstead({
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

/** A line over the list: what is on screen may be old, or not all of it. */
export function PageStale({
  onRetry,
  children,
}: {
  readonly onRetry?: () => void;
  readonly children: ReactNode;
}) {
  return (
    <div
      role="status"
      className="m-3 flex items-center justify-between gap-3 rounded-lg border border-warning/30 bg-warning-surface px-3 py-2 text-xs"
    >
      <span>{children}</span>
      {onRetry ? (
        <Button size="xs" variant="outline" onClick={onRetry}>
          <T>Try again</T>
        </Button>
      ) : null}
    </div>
  );
}
