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
  keyNames,
  keyLabel,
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

/** Takes one key for this server on one computer. What is typed is sent once and not kept here. */
function KeyField({
  owner,
  name,
  variable,
  computer,
  onSaved,
}: {
  readonly owner: MoorageMcpOwner;
  readonly name: string;
  readonly variable: string;
  readonly computer: string;
  readonly onSaved: () => void;
}) {
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const save = async () => {
    if (value === "" || saving) return;
    setSaving(true);
    const problem = await setMcpServerKey(owner, name, variable, value);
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
          {keyLabel(variable)} on {computer}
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

/** What the computer that keeps Products does with a server, in as few lines as say it. */
function Here({
  here,
  computer,
  mayChange,
}: {
  readonly here: MoorageMcpServerHere;
  readonly computer: string;
  readonly mayChange: boolean;
}) {
  if (!here.runs) return <span className="block">Not for {computer}.</span>;
  if (here.missingKeys.length > 0)
    return <span className="block">Agents get it once {computer} has its key.</span>;
  const titles = (state: MoorageMcpServerHere["projects"][number]["state"]) =>
    here.projects.filter((project) => project.state === state);
  const given = titles("given");
  const kept = [...titles("own"), ...titles("removed")];
  return (
    <>
      <span className="block">
        {given.length > 0
          ? `On ${computer}: in ${LIST.format(given.map(({ title }) => title))}.`
          : kept.length === 0
            ? `No project on ${computer} gets it yet.`
            : null}
      </span>
      {kept.map(({ id, title, state }) => (
        <span key={id} className="flex flex-wrap items-center gap-x-2">
          {state === "own"
            ? `${title} on ${computer} has its own server with this name.`
            : `It was removed from ${title} on ${computer}.`}
          <Button
            size="xs"
            variant="link"
            disabled={!mayChange}
            onClick={() =>
              void tell(
                `“${here.name}” was not changed`,
                putBackMcpServer(here.owner, here.name, id),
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
  here,
  computer,
  mayChange,
  note,
  control,
}: {
  /** Whose server it is. */
  readonly owner: MoorageMcpOwner;
  readonly server: MoorageMcpServer;
  readonly here: MoorageMcpServerHere | undefined;
  readonly computer: string;
  readonly mayChange: boolean;
  /** Said in place of what the computer does with it. */
  readonly note?: string | undefined;
  readonly control: ReactNode;
}) {
  const [changingKeys, setChangingKeys] = useState(false);
  const keys = keyNames(server.transport);
  const asked = note !== undefined ? [] : changingKeys ? keys : (here?.missingKeys ?? []);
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
          {note !== undefined ? (
            <span className="block">{note}</span>
          ) : here === undefined ? null : (
            <Here here={here} computer={computer} mayChange={mayChange} />
          )}
        </>
      }
      control={
        <span className="flex items-center gap-1">
          {note === undefined && keys.length > 0 && here?.missingKeys.length === 0 ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={!mayChange}
              onClick={() => setChangingKeys((open) => !open)}
            >
              {changingKeys ? "Keep key" : "Change key"}
            </Button>
          ) : null}
          {control}
        </span>
      }
    >
      {asked.length === 0 || !mayChange ? null : (
        <div className="grid max-w-md gap-2 pt-2 pb-2">
          {asked.map((variable) => (
            <KeyField
              key={variable}
              owner={owner}
              name={server.name}
              variable={variable}
              computer={computer}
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
  const { data, error, tooOld, computer, mayChange, hereOf } = useProductMcpServers(owner);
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
              here={hereOf(owner, server.name)}
              computer={computer}
              mayChange={mayChange}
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
              here={undefined}
              computer={computer}
              mayChange={mayChange}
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
