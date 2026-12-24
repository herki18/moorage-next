import { useAtomValue } from "@effect/atom-react";
import { copyKindLabel, copyStateText } from "@t3tools/client-runtime/moorage-copies";
import { createMoorageCopiesEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-copies";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MoorageCopiesSent, MoorageSentCopy } from "@t3tools/contracts/moorageCopies";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useMessages } from "gt-react";

import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { connectionAtomRuntime } from "~/connection/runtime";
import { useRelativeTimeState } from "~/hooks/useRelativeTimeState";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import type { ProductsHome } from "./store";

const copiesEnvironment = createMoorageCopiesEnvironmentAtoms(connectionAtomRuntime);

/** An older server that keeps Products sends none and has no answer. */
const sendsCopiesAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
        .moorageCopies !== undefined,
  ),
);

type Computer = MoorageCopiesSent["computers"][number];

function CopyState({
  copy,
  named,
}: {
  readonly copy: MoorageSentCopy;
  /** Says which kind it is about. */
  readonly named: boolean;
}) {
  const resolve = useMessages();
  const age = useRelativeTimeState(
    copy.confirmedAt === null ? null : new Date(copy.confirmedAt).toISOString(),
  );
  const kind = named ? copyKindLabel(copy.kind, resolve) : null;
  const text = copyStateText(copy, age.status === "relative" ? age.label : null, resolve);
  return <span className="block">{kind === null ? text : `${kind}: ${text}`}</span>;
}

/** One line for each kind, or a single one for what is wrong with the computer as a whole. */
function linesOf(copies: ReadonlyArray<MoorageSentCopy>) {
  const [first] = copies;
  const alike =
    first !== undefined &&
    first.problem !== null &&
    copies.every(
      ({ problem, current, confirmedAt }) =>
        problem?.reason === first.problem?.reason &&
        current === first.current &&
        (confirmedAt === null) === (first.confirmedAt === null),
    );
  return alike
    ? [{ copy: first, named: false }]
    : copies.map((copy) => ({ copy, named: copies.length > 1 }));
}

function ComputerRow({ label, copies }: Pick<Computer, "label" | "copies">) {
  return (
    <SettingsRow
      title={label}
      description={linesOf(copies).map(({ copy, named }) => (
        <CopyState key={copy.kind} copy={copy} named={named} />
      ))}
    />
  );
}

/** Which linked computers have what this server gives its threads. Nothing while none is linked. */
export function LinkedCopies({ home }: { readonly home: ProductsHome }) {
  const gt = useGT();
  const id = home.server?.id ?? null;
  const answers = useAtomValue(id === null ? NOWHERE : sendsCopiesAtom(id));
  const { data } = useEnvironmentQuery(
    id === null || !answers || !home.connected
      ? null
      : copiesEnvironment.sent({ environmentId: id, input: {} }),
  );
  const rows = (data?.computers ?? []).filter(({ copies }) => copies.length > 0);
  if (rows.length === 0) return null;
  return (
    <SettingsSection
      title={gt`Linked computers`}
      description={gt`Threads there get the instructions, skills and MCP servers from here, also while this server is away. Each computer keeps a copy for all your products.`}
    >
      {rows.map(({ environmentId, label, copies }) => (
        <ComputerRow key={environmentId} label={label} copies={copies} />
      ))}
    </SettingsSection>
  );
}

const NOWHERE = Atom.make(false);
