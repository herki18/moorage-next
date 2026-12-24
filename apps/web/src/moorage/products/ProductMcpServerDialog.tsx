/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import {
  draftConfig,
  draftOf,
  draftProblem,
  draftProblemCopy,
  newVariableDraft,
  type McpServerDraft,
  type McpServerDraftProblem,
  type McpVariableDraft,
} from "@t3tools/client-runtime/mcp-server-form";
import type {
  MoorageMcpOwner,
  MoorageMcpServer,
  MoorageMcpSystem,
} from "@t3tools/contracts/moorageMcpServers";
import { useMessages } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import { ArgumentRows } from "~/components/settings/ArgumentRows";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import {
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { saveMcpServer, SYSTEMS } from "./mcpServers";

/** A secret has no value here: the check for one is about T3 Code's own form, where it is typed. */
const withoutSecrets = (draft: McpServerDraft): McpServerDraft => ({
  ...draft,
  variables: draft.variables.map((variable) =>
    variable.sensitive ? { ...variable, value: "", savedAs: variable.name } : variable,
  ),
});

function Problem({ problem }: { readonly problem: McpServerDraftProblem | undefined }) {
  const m = useMessages();
  return problem === undefined ? null : (
    <span role="alert" className="text-xs text-destructive-foreground">
      {m(draftProblemCopy(problem))}
    </span>
  );
}

function Field({
  label,
  problem,
  children,
}: {
  readonly label: string;
  readonly problem?: McpServerDraftProblem | undefined;
  readonly children: ReactNode;
}) {
  return (
    <label className="grid gap-1.5 text-sm">
      <span className="font-medium">{label}</span>
      {children}
      <Problem problem={problem} />
    </label>
  );
}

function VariableRow({
  variable,
  http,
  problem,
  onChange,
  onRemove,
}: {
  readonly variable: McpVariableDraft;
  readonly http: boolean;
  readonly problem: McpServerDraftProblem | undefined;
  readonly onChange: (patch: Partial<McpVariableDraft>) => void;
  readonly onRemove: () => void;
}) {
  return (
    <div className="grid gap-1">
      <div className="flex min-w-0 flex-wrap items-center gap-2 sm:flex-nowrap">
        <Input
          size="sm"
          className="sm:w-44 sm:shrink-0"
          value={variable.name}
          autoComplete="off"
          spellCheck={false}
          placeholder={http ? "Authorization" : "API_KEY"}
          aria-label={http ? "Header name" : "Variable name"}
          aria-invalid={problem?.reason === "name" || problem?.reason === "duplicate"}
          onChange={(event) => onChange({ name: event.target.value })}
        />
        {variable.sensitive ? (
          <span className="min-w-0 flex-1 text-xs text-muted-foreground">
            You enter it after this
          </span>
        ) : (
          <Input
            dir="ltr"
            size="sm"
            className="min-w-0 flex-1"
            value={variable.value}
            autoComplete="off"
            spellCheck={false}
            placeholder="Value"
            aria-label={`Value of ${variable.name}`}
            onChange={(event) => onChange({ value: event.target.value })}
          />
        )}
        <label className="flex shrink-0 items-center gap-2 text-sm">
          <Checkbox
            checked={variable.sensitive}
            onCheckedChange={(sensitive) => onChange({ sensitive, value: "" })}
          />
          Secret
        </label>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost-destructive"
          aria-label={http ? "Remove header" : "Remove variable"}
          onClick={onRemove}
        >
          <XIcon aria-hidden />
        </Button>
      </div>
      <Problem problem={problem} />
    </div>
  );
}

/** Adds or changes one server of a Product or Project. It never asks for a key. */
export function ProductMcpServerForm({
  owner,
  server,
  taken,
  onClose,
}: {
  readonly owner: MoorageMcpOwner;
  /** The one to change; undefined to add one. */
  readonly server: MoorageMcpServer | undefined;
  readonly taken: ReadonlySet<string>;
  readonly onClose: () => void;
}) {
  const formId = useId();
  const [draft, setDraft] = useState(() => draftOf(server?.name ?? "", server?.transport));
  const [systems, setSystems] = useState<ReadonlySet<MoorageMcpSystem>>(
    () => new Set(server?.systems ?? SYSTEMS.map(({ value }) => value)),
  );
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const http = draft.kind === "http";
  const problem = attempted ? draftProblem(withoutSecrets(draft), taken) : undefined;
  const nowhere = !http && systems.size === 0;
  const update = (patch: Partial<McpServerDraft>) =>
    setDraft((current) => ({ ...current, ...patch }));

  const submit = async () => {
    setAttempted(true);
    const checked = withoutSecrets(draft);
    if (saving || nowhere || draftProblem(checked, taken) !== undefined) return;
    setSaving(true);
    const problemOnSave = await saveMcpServer({
      owner,
      name: draft.name.trim(),
      transport: draftConfig(checked).transport,
      systems: http ? [] : [...systems],
      expectedRevision: server?.revision ?? 0,
    });
    setSaving(false);
    if (problemOnSave === null) onClose();
    else setRefused(problemOnSave);
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {server === undefined ? "Add an MCP server" : `Edit ${server.name}`}
        </DialogTitle>
        <DialogDescription>
          {owner.kind === "product"
            ? "Agents get it in every project of this product."
            : "Agents get it in this project."}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <form
          id={formId}
          className="grid gap-4"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <Field label="Name" problem={problem?.field === "name" ? problem : undefined}>
            <Input
              value={draft.name}
              disabled={server !== undefined}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={problem?.field === "name"}
              onChange={(event) => update({ name: event.target.value })}
            />
          </Field>
          <ToggleGroup
            aria-label="How agents reach it"
            value={[draft.kind]}
            onValueChange={(values) => {
              const kind = values[0];
              if (kind === "stdio" || kind === "http") update({ kind });
            }}
          >
            <ToggleGroupItem value="stdio">Command</ToggleGroupItem>
            <ToggleGroupItem value="http">URL</ToggleGroupItem>
          </ToggleGroup>
          {http ? (
            <Field label="URL" problem={problem?.field === "url" ? problem : undefined}>
              <Input
                value={draft.url}
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                placeholder="https://"
                aria-invalid={problem?.field === "url"}
                onChange={(event) => update({ url: event.target.value })}
              />
            </Field>
          ) : (
            <>
              <Field label="Command" problem={problem?.field === "command" ? problem : undefined}>
                <Input
                  dir="ltr"
                  value={draft.command}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="npx"
                  aria-invalid={problem?.field === "command"}
                  onChange={(event) => update({ command: event.target.value })}
                />
              </Field>
              <ArgumentRows rows={draft.args} onChange={(args) => update({ args })}>
                {({ title, description, addButton, list }) => (
                  <div className="grid gap-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <Label render={<span />} className="grow basis-0">
                        {title}
                      </Label>
                      {addButton}
                    </div>
                    {list}
                    <p className="text-xs text-muted-foreground">{description}</p>
                  </div>
                )}
              </ArgumentRows>
              <div className="grid gap-2" role="group" aria-label="Works on">
                <Label render={<span />}>Works on</Label>
                <div className="flex flex-wrap gap-4">
                  {SYSTEMS.map(({ value, label }) => (
                    <label key={value} className="flex items-center gap-2 text-sm">
                      <Checkbox
                        checked={systems.has(value)}
                        onCheckedChange={(on) =>
                          setSystems((current) => {
                            const next = new Set(current);
                            if (on) next.add(value);
                            else next.delete(value);
                            return next;
                          })
                        }
                      />
                      {label}
                    </label>
                  ))}
                </div>
                {attempted && nowhere ? (
                  <span role="alert" className="text-xs text-destructive-foreground">
                    Choose at least one.
                  </span>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    The command starts on each computer, so it must exist there.
                  </p>
                )}
              </div>
            </>
          )}
          <div className="grid gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label render={<span />} className="grow basis-0">
                {http ? "Headers" : "Environment variables"}
              </Label>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => update({ variables: [...draft.variables, newVariableDraft()] })}
              >
                <PlusIcon aria-hidden />
                {http ? "Add header" : "Add variable"}
              </Button>
            </div>
            {draft.variables.map((variable) => (
              <VariableRow
                key={variable.id}
                variable={variable}
                http={http}
                problem={
                  problem?.field === "variable" && problem.id === variable.id ? problem : undefined
                }
                onChange={(patch) =>
                  update({
                    variables: draft.variables.map((entry) =>
                      entry.id === variable.id ? { ...entry, ...patch } : entry,
                    ),
                  })
                }
                onRemove={() =>
                  update({ variables: draft.variables.filter(({ id }) => id !== variable.id) })
                }
              />
            ))}
            <p className="text-xs text-muted-foreground">
              Mark a key as secret. You enter it once after this. Each computer keeps it for itself,
              and it is never stored with the product.
            </p>
          </div>
          {refused === null ? null : (
            <p role="alert" className="text-sm text-destructive-foreground">
              {refused}
            </p>
          )}
        </form>
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" form={formId} disabled={saving} aria-busy={saving}>
          {server === undefined ? "Add server" : "Save"}
        </Button>
      </DialogFooter>
    </>
  );
}
