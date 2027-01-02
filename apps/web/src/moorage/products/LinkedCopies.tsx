import { copyKindLabel, copyStateText } from "@t3tools/client-runtime/moorage-copies";
import type { MoorageCopiesSent, MoorageSentCopy } from "@t3tools/contracts/moorageCopies";
import { useGT, useMessages } from "gt-react";

import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { useRelativeTimeState } from "~/hooks/useRelativeTimeState";
import { useLinkedComputers } from "./linkedComputers";
import type { ProductsHome } from "./store";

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

function ComputerRow({ label, copies, agentsAsk }: Omit<Computer, "environmentId">) {
  const gt = useGT();
  return (
    <SettingsRow
      title={label}
      description={
        <>
          {linesOf(copies).map(({ copy, named }) => (
            <CopyState key={copy.kind} copy={copy} named={named} />
          ))}
          {agentsAsk === false ? (
            <span className="block">{gt`Update Moorage Next there so its agents can use Work Items.`}</span>
          ) : null}
        </>
      }
    />
  );
}

/** Which linked computers have what this server gives its threads. Nothing while none is linked. */
export function LinkedCopies({ home }: { readonly home: ProductsHome }) {
  const gt = useGT();
  const rows = useLinkedComputers(home).filter(({ copies }) => copies.length > 0);
  if (rows.length === 0) return null;
  return (
    <SettingsSection
      title={gt`Linked computers`}
      description={gt`Threads there get the instructions, skills and MCP servers from here, also while this server is away. Each computer keeps a copy for all your products.`}
    >
      {rows.map(({ environmentId, ...computer }) => (
        <ComputerRow key={environmentId} {...computer} />
      ))}
    </SettingsSection>
  );
}
