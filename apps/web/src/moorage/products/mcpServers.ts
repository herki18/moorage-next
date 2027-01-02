import { useAtomValue } from "@effect/atom-react";
import { createMoorageMcpServersEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-mcp-servers";
import type { McpServerTransport } from "@t3tools/contracts/agentTools";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  MoorageMcpOwner,
  MoorageMcpServerHere,
  MoorageMcpSystem,
} from "@t3tools/contracts/moorageMcpServers";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "~/connection/runtime";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { environmentPresentations } from "~/state/presentation";
import { useLinkedComputers } from "./linkedComputers";
import { send, sendTo, useProductsState } from "./store";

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

/** One computer the app is connected to that gives its projects these servers. */
export interface McpComputer {
  readonly id: EnvironmentId;
  readonly label: string;
  readonly mayChange: boolean;
  readonly servers: ReadonlyArray<MoorageMcpServerHere>;
}

/** The server that keeps Products first, then the linked ones. One that is away is not in it. */
const computersAtom = Atom.family((home: EnvironmentId) =>
  Atom.make((get): ReadonlyArray<McpComputer> =>
    [...get(environmentPresentations.presentationsAtom)]
      .flatMap(([id, { connection, entry }]) => {
        const capabilities = get(serverEnvironment.configValueAtom(id))?.environment.capabilities;
        const applies =
          id === home
            ? capabilities?.moorageMcpServers === true
            : capabilities?.moorageCopies?.includes("mcp-servers") === true;
        if (!applies || connection.phase !== "connected") return [];
        const here = Option.getOrUndefined(
          AsyncResult.value(get(mcpServersEnvironment.here({ environmentId: id, input: {} }))),
        );
        return [
          {
            id,
            label: entry.target.label,
            mayChange: get(mcpServersEnvironment.setKey.permissionAtom(id)),
            servers: here?.servers ?? [],
          },
        ];
      })
      .toSorted((left, right) => Number(right.id === home) - Number(left.id === home)),
  ),
);
const NO_COMPUTERS = Atom.make<ReadonlyArray<McpComputer>>([]);

export const hereOf = (
  { servers }: McpComputer,
  owner: MoorageMcpOwner,
  name: string,
): MoorageMcpServerHere | undefined =>
  servers.find(
    (entry) =>
      entry.owner.kind === owner.kind && entry.owner.slug === owner.slug && entry.name === name,
  );

/** The servers of a Product or Project, and the computers that give them to their projects. */
export function useProductMcpServers(owner: MoorageMcpOwner) {
  const { home } = useProductsState();
  const { server, connected } = home;
  const id = server?.id ?? null;
  const answers = useAtomValue(id === null ? NOWHERE : answersAtom(id));
  const linked = useLinkedComputers(home);
  const environmentId = answers === true ? id : null;
  const read = useEnvironmentQuery(
    environmentId === null ? null : mcpServersEnvironment.get({ environmentId, input: { owner } }),
  );
  const computers = useAtomValue(id === null ? NO_COMPUTERS : computersAtom(id));
  const allowed = useAtomValue(mcpServersEnvironment.save.permissionAtom(id));
  return {
    data: read.data,
    error: read.error,
    tooOld: answers === false,
    computers,
    /** Linked ones the app is not connected to itself, so it can't ask them or give them a key. */
    outOfReach: linked.flatMap(({ environmentId, label, copies }) => {
      const copy = copies.find(({ kind }) => kind === "mcp-servers");
      return copy === undefined || computers.some((computer) => computer.id === environmentId)
        ? []
        : [{ label, current: copy.current && copy.problem === null }];
    }),
    mayChange: connected && allowed,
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

/**
 * Hands a key to each of these computers over the app's own connection to it. No server passes it
 * on, and the one that keeps Products gets it only for its own projects.
 */
export async function setMcpServerKey(
  computers: ReadonlyArray<McpComputer>,
  input: {
    readonly owner: MoorageMcpOwner;
    readonly name: string;
    readonly variable: string;
    readonly value: string;
  },
): Promise<string | null> {
  const problems = await Promise.all(
    computers.map(async ({ id, label }) => {
      const problem = problemOf(await sendTo(id, mcpServersEnvironment.setKey, input));
      return problem === null ? [] : [`${label}: ${problem}`];
    }),
  );
  return problems.flat().join(" ") || null;
}

export const putBackMcpServer = async (
  computer: McpComputer,
  owner: MoorageMcpOwner,
  name: string,
  projectId: MoorageMcpServerHere["projects"][number]["id"],
) =>
  problemOf(await sendTo(computer.id, mcpServersEnvironment.putBack, { owner, name, projectId }));
