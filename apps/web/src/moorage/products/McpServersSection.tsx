/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { mcpServerTransportSummary } from "@t3tools/contracts/agentTools";
import type {
  MoorageMcpOwner,
  MoorageMcpServer,
  MoorageMcpServerHere,
} from "@t3tools/contracts/moorageMcpServers";
import { PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { Button } from "~/components/ui/button";
import { Dialog, DialogPopup } from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Switch } from "~/components/ui/switch";
import { toastManager } from "~/components/ui/toast";
import { readLocalApi } from "~/localApi";
import {
  hereOf,
  keyLabel,
  keyNames,
  type McpComputer,
  putBackMcpServer,
  removeMcpServer,
  setMcpServerKey,
  switchMcpServer,
  SYSTEMS,
  useProductMcpServers,
} from "./mcpServers";
import { ProductMcpServerForm } from "./ProductMcpServerDialog";

const LIST = new Intl.ListFormat("en-GB");

const tell = async (title: string, change: Promise<string | null>) => {
  const refused = await change;
  if (refused !== null) toastManager.add({ type: "error", title, description: refused });
};

/** Takes one key for this server and hands it to every computer named. It is not kept here. */
function KeyField({
  owner,
  name,
  variable,
  computers,
  onSaved,
}: {
  readonly owner: MoorageMcpOwner;
  readonly name: string;
  readonly variable: string;
  readonly computers: ReadonlyArray<McpComputer>;
  readonly onSaved: () => void;
}) {
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const save = async () => {
    if (value === "" || saving) return;
    setSaving(true);
    const problem = await setMcpServerKey(computers, { owner, name, variable, value });
    setSaving(false);
    setRefused(problem);
    if (problem !== null) return;
    setValue("");
    onSaved();
  };
  return (
    <form
      className="grid gap-1"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <label className="grid gap-1 text-xs">
        <span className="text-muted-foreground">
          {keyLabel(variable)} for {LIST.format(computers.map(({ label }) => label))}
        </span>
        <span className="flex items-center gap-2">
          <Input
            size="sm"
            type="password"
            className="min-w-0 flex-1"
            autoComplete="off"
            spellCheck={false}
            value={value}
            aria-invalid={refused !== null}
            onChange={(event) => {
              setValue(event.target.value);
              setRefused(null);
            }}
          />
          <Button type="submit" size="sm" variant="outline" disabled={value === "" || saving}>
            Save key
          </Button>
        </span>
      </label>
      {refused === null ? null : (
        <p role="alert" className="text-xs text-destructive-foreground">
          {refused}
        </p>
      )}
    </form>
  );
}

/** What one computer does with a server, in as few lines as say it. */
function OnComputer({
  computer,
  here,
}: {
  readonly computer: McpComputer;
  readonly here: MoorageMcpServerHere;
}) {
  if (!here.runs) return <span className="block">Not for {computer.label}.</span>;
  if (here.missingKeys.length > 0)
    return <span className="block">Agents on {computer.label} get it once it has its key.</span>;
  const given = here.projects.filter(({ state }) => state === "given");
  const kept = here.projects.filter(({ state }) => state === "own" || state === "removed");
  return (
    <>
      {given.length === 0 && kept.length > 0 ? null : (
        <span className="block">
          {given.length > 0
            ? `On ${computer.label}: in ${LIST.format(given.map(({ title }) => title))}.`
            : `No project on ${computer.label} gets it yet.`}
        </span>
      )}
      {kept.map(({ id, title, state }) => (
        <span key={id} className="flex flex-wrap items-center gap-x-2">
          {state === "own"
            ? `${title} on ${computer.label} has its own server with this name.`
            : `It was removed from ${title} on ${computer.label}.`}
          <Button
            size="xs"
            variant="link"
            disabled={!computer.mayChange}
            onClick={() =>
              void tell(
                `“${here.name}” was not changed`,
                putBackMcpServer(computer, here.owner, here.name, id),
              )
            }
          >
            {state === "own" ? "Use this one instead" : "Put it back"}
          </Button>
        </span>
      ))}
    </>
  );
}

function ServerRow({
  owner,
  server,
  computers,
  outOfReach,
  note,
  control,
}: {
  /** Whose server it is. */
  readonly owner: MoorageMcpOwner;
  readonly server: MoorageMcpServer;
  readonly computers: ReadonlyArray<McpComputer>;
  readonly outOfReach: ReadonlyArray<{ readonly label: string; readonly current: boolean }>;
  /** Said in place of what the computers do with it. */
  readonly note?: string | undefined;
  readonly control: ReactNode;
}) {
  const [changingKeys, setChangingKeys] = useState(false);
  const on = computers.flatMap((computer) => {
    const here = hereOf(computer, owner, server.name);
    return here === undefined ? [] : [{ computer, here }];
  });
  const keys = keyNames(server.transport);
  const askable = note === undefined ? on.filter(({ computer }) => computer.mayChange) : [];
  const running = askable.filter(({ here }) => here.runs);
  const asked = keys.flatMap((variable) => {
    const needing = running.filter(
      ({ here }) => changingKeys || here.missingKeys.includes(variable),
    );
    return needing.length === 0
      ? []
      : [{ variable, computers: needing.map(({ computer }) => computer) }];
  });
  const complete = running.length > 0 && running.every(({ here }) => here.missingKeys.length === 0);
  const systems = SYSTEMS.filter(({ value }) => server.systems?.includes(value));
  return (
    <SettingsRow
      title={server.name}
      description={
        <>
          <span className="block font-mono wrap-anywhere" dir="ltr">
            {mcpServerTransportSummary(server.transport)}
          </span>
          {systems.length === 0 ? null : (
            <span className="block">Only on {LIST.format(systems.map(({ label }) => label))}.</span>
          )}
          {note === undefined ? (
            <>
              {on.map(({ computer, here }) => (
                <OnComputer key={computer.id} computer={computer} here={here} />
              ))}
              {outOfReach.map(({ label, current }) => (
                <span key={label} className="block">
                  {!current
                    ? `${label} gets it once it answers.`
                    : keys.length === 0
                      ? `Also sent to ${label}.`
                      : `Also sent to ${label}. Its key can only be entered in an app connected to it.`}
                </span>
              ))}
            </>
          ) : (
            <span className="block">{note}</span>
          )}
        </>
      }
      control={
        <span className="flex items-center gap-1">
          {keys.length > 0 && complete ? (
            <Button size="sm" variant="ghost" onClick={() => setChangingKeys((open) => !open)}>
              {changingKeys ? "Keep key" : "Change key"}
            </Button>
          ) : null}
          {control}
        </span>
      }
    >
      {asked.length === 0 ? null : (
        <div className="grid max-w-md gap-2 pt-2 pb-2">
          {asked.map((entry) => (
            <KeyField
              key={entry.variable}
              owner={owner}
              name={server.name}
              variable={entry.variable}
              computers={entry.computers}
              onSaved={() => setChangingKeys(false)}
            />
          ))}
        </div>
      )}
    </SettingsRow>
  );
}

/** The MCP servers of a Product or Project, and for a Project those it gets from its Product. */
export function McpServersSection({
  kind,
  slug,
  description,
}: MoorageMcpOwner & { readonly description: string }) {
  const owner = { kind, slug };
  const { data, error, tooOld, computers, outOfReach, mayChange } = useProductMcpServers(owner);
  const [editing, setEditing] = useState<{ readonly server: MoorageMcpServer | undefined } | null>(
    null,
  );
  const remove = async (server: MoorageMcpServer) => {
    const api = readLocalApi();
    if (!api) return;
    const confirmed = await settlePromise(() =>
      api.dialogs.confirm(
        [
          `Remove the MCP server "${server.name}"?`,
          "Projects that got it from here lose it, and its keys are forgotten.",
        ].join("\n"),
        { variant: "destructive" },
      ),
    );
    if (!(confirmed._tag === "Success" && confirmed.value)) return;
    await tell(
      `“${server.name}” was not removed`,
      removeMcpServer(owner, server.name, server.revision),
    );
  };
  return (
    <SettingsSection
      title="MCP servers"
      description={description}
      headerAction={
        <Button
          size="xs"
          variant="outline"
          disabled={!mayChange || data === null}
          onClick={() => setEditing({ server: undefined })}
        >
          <PlusIcon />
          Add server
        </Button>
      }
    >
      {data === null ? (
        <p className="px-3 py-3 text-sm text-muted-foreground sm:px-4" role="status">
          {tooOld
            ? "The server that keeps products is too old for this. Update it first."
            : (error ?? "Reading them…")}
        </p>
      ) : data.servers.length === 0 && data.inherited.length === 0 ? (
        <p className="px-3 py-3 text-sm text-muted-foreground sm:px-4">No MCP servers yet.</p>
      ) : (
        <>
          {data.servers.map((server) => (
            <ServerRow
              key={`own:${server.name}`}
              owner={owner}
              server={server}
              computers={computers}
              outOfReach={outOfReach}
              control={
                <>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={`Edit ${server.name}`}
                    disabled={!mayChange}
                    onClick={() => setEditing({ server })}
                  >
                    <PencilIcon />
                  </Button>
                  <Button
                    size="icon-sm"
                    variant="ghost-destructive"
                    aria-label={`Remove ${server.name}`}
                    disabled={!mayChange}
                    onClick={() => void remove(server)}
                  >
                    <Trash2Icon />
                  </Button>
                </>
              }
            />
          ))}
          {data.inherited.map(({ server, state }) => (
            <ServerRow
              key={`product:${server.name}`}
              owner={owner}
              server={server}
              computers={[]}
              outOfReach={[]}
              note={
                state === "replaced"
                  ? "From the product. This project's own server is used instead."
                  : state === "off"
                    ? "From the product. Off in this project."
                    : "From the product."
              }
              control={
                state === "replaced" ? null : (
                  <Switch
                    checked={state === "on"}
                    disabled={!mayChange}
                    aria-label={`Use ${server.name} in this project`}
                    onCheckedChange={(on) =>
                      void tell(
                        `“${server.name}” was not changed`,
                        switchMcpServer(slug, server.name, on),
                      )
                    }
                  />
                )
              }
            />
          ))}
        </>
      )}
      <Dialog
        open={editing !== null}
        onOpenChange={(open) => (open ? undefined : setEditing(null))}
      >
        <DialogPopup className="max-w-xl">
          {editing === null ? null : (
            <ProductMcpServerForm
              owner={owner}
              server={editing.server}
              taken={
                new Set(
                  (data?.servers ?? [])
                    .map(({ name }) => name)
                    .filter((name) => name !== editing.server?.name),
                )
              }
              onClose={() => setEditing(null)}
            />
          )}
        </DialogPopup>
      </Dialog>
    </SettingsSection>
  );
}
