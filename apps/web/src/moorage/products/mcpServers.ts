import { useAtomValue } from "@effect/atom-react";
import { createMoorageMcpServersEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-mcp-servers";
import type { McpServerTransport } from "@t3tools/contracts/agentTools";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  MoorageMcpOwner,
  MoorageMcpServerHere,
  MoorageMcpSystem,
} from "@t3tools/contracts/moorageMcpServers";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "~/connection/runtime";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { send, useProductsState } from "./store";

const mcpServersEnvironment = createMoorageMcpServersEnvironmentAtoms(connectionAtomRuntime);

/** False for a server from before this; null while it is not known. */
const answersAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    return config === null ? null : config.environment.capabilities.moorageMcpServers === true;
  }),
);
const NOWHERE = Atom.make(null);

/** As the server names the key of a registered OAuth client. */
const CLIENT_SECRET = "oauth:clientSecret";
export const keyLabel = (variable: string) =>
  variable === CLIENT_SECRET ? "Client secret" : variable;
export const keyNames = (transport: McpServerTransport): ReadonlyArray<string> => [
  ...(transport.type === "stdio" ? transport.env : transport.headers).flatMap(
    ({ name, sensitive }) => (sensitive ? [name] : []),
  ),
  ...(transport.type === "http" && transport.oauth?.clientSecret?.sensitive === true
    ? [CLIENT_SECRET]
    : []),
];
export const SYSTEMS: ReadonlyArray<{ readonly value: MoorageMcpSystem; readonly label: string }> =
  [
    { value: "linux", label: "Linux" },
    { value: "windows", label: "Windows" },
    { value: "macos", label: "macOS" },
  ];

/** The servers of a Product or Project, and what the computer that keeps Products does with them. */
export function useProductMcpServers(owner: MoorageMcpOwner) {
  const { server, connected } = useProductsState().home;
  const id = server?.id ?? null;
  const answers = useAtomValue(id === null ? NOWHERE : answersAtom(id));
  const environmentId = answers === true ? id : null;
  const read = useEnvironmentQuery(
    environmentId === null ? null : mcpServersEnvironment.get({ environmentId, input: { owner } }),
  );
  const here = useEnvironmentQuery(
    environmentId === null ? null : mcpServersEnvironment.here({ environmentId, input: {} }),
  );
  const allowed = useAtomValue(mcpServersEnvironment.save.permissionAtom(id));
  return {
    data: read.data,
    error: read.error,
    tooOld: answers === false,
    computer: server?.label ?? "",
    mayChange: connected && allowed,
    hereOf: (of: MoorageMcpOwner, name: string): MoorageMcpServerHere | undefined =>
      here.data?.servers.find(
        (entry) =>
          entry.owner.kind === of.kind && entry.owner.slug === of.slug && entry.name === name,
      ),
  };
}

/** Null when it was kept; otherwise what to tell the person. */
const problemOf = (sent: Awaited<ReturnType<typeof send>>) =>
  "problem" in sent ? sent.problem : null;

export const saveMcpServer = async (input: {
  readonly owner: MoorageMcpOwner;
  readonly name: string;
  readonly transport: McpServerTransport;
  readonly systems: ReadonlyArray<MoorageMcpSystem>;
  readonly expectedRevision: number;
}) => problemOf(await send(mcpServersEnvironment.save, input));

export const removeMcpServer = async (
  owner: MoorageMcpOwner,
  name: string,
  expectedRevision: number,
) => problemOf(await send(mcpServersEnvironment.remove, { owner, name, expectedRevision }));

export const switchMcpServer = async (project: string, name: string, on: boolean) =>
  problemOf(await send(mcpServersEnvironment.switch, { project, name, on }));

export const setMcpServerKey = async (
  owner: MoorageMcpOwner,
  name: string,
  variable: string,
  value: string,
) => problemOf(await send(mcpServersEnvironment.setKey, { owner, name, variable, value }));

export const putBackMcpServer = async (
  owner: MoorageMcpOwner,
  name: string,
  projectId: MoorageMcpServerHere["projects"][number]["id"],
) => problemOf(await send(mcpServersEnvironment.putBack, { owner, name, projectId }));
