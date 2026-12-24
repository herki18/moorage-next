import { useAtomValue } from "@effect/atom-react";
import { createMoorageCopiesEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-copies";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MoorageCopiesSent, MoorageSentCopy } from "@t3tools/contracts/moorageCopies";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";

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

/** The one to tell about: a computer that lacks one kind is not up to date. */
const worst = (copies: ReadonlyArray<MoorageSentCopy>) =>
  copies.find(({ current }) => !current) ??
  copies.find(({ problem }) => problem !== null) ??
  copies[0];

function useCopyState(copy: MoorageSentCopy) {
  const gt = useGT();
  const age = useRelativeTimeState(
    copy.confirmedAt === null ? null : new Date(copy.confirmedAt).toISOString(),
  );
  const { problem, current } = copy;
  const confirmed = age.status === "relative" ? age.label : null;
  switch (problem?.reason) {
    case "older":
      return gt`Needs a newer Moorage Next.`;
    case "no-full-access":
      return gt`Is linked without full access. Link it again with full access.`;
    case "keeps-its-own":
      return gt`Keeps its own products.`;
    case "other-home":
      return problem.by === undefined
        ? gt`Takes its copy from another server. End that link there first.`
        : gt`Takes its copy from ${{ server: problem.by }}. End that link there first.`;
    case "off":
      return gt`Has linked environments turned off.`;
    case "link-ended":
      return gt`Its link has ended. Link it again.`;
    case "too-large":
      return gt`What you write here is too large to send. Shorten or remove some of it.`;
    case "unreadable":
      return gt`Has not got the newest: it could not be read here. This server's log says why.`;
    case "failed":
      if (confirmed === null)
        return gt`Answered, but has no copy: it could not take it. This server's log says why.`;
      return current
        ? gt`Up to date, confirmed ${{ age: confirmed }}. The last check failed; this server's log says why.`
        : gt`Answered, but could not take the newest. It has what was newest ${{ age: confirmed }}. This server's log says why.`;
    case "unreachable":
      if (confirmed === null) return gt`Has no copy yet. It gets one once it answers.`;
      return current
        ? gt`Up to date, confirmed ${{ age: confirmed }}. It did not answer since.`
        : gt`Did not take the newest. It has what was newest ${{ age: confirmed }}, and gets the rest once it answers.`;
    case undefined:
      if (current && confirmed !== null) return gt`Up to date, confirmed ${{ age: confirmed }}.`;
      return gt`Gets its copy within a minute.`;
  }
}

function ComputerRow({ label, copy }: { readonly label: string; readonly copy: MoorageSentCopy }) {
  return <SettingsRow title={label} description={useCopyState(copy)} />;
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
  const rows = (data?.computers ?? []).flatMap(({ environmentId, label, copies }: Computer) => {
    const copy = worst(copies);
    return copy === undefined ? [] : [{ environmentId, label, copy }];
  });
  if (rows.length === 0) return null;
  return (
    <SettingsSection
      title={gt`Linked computers`}
      description={gt`Threads there get what you write here, also while this server is away.`}
    >
      {rows.map(({ environmentId, label, copy }) => (
        <ComputerRow key={environmentId} label={label} copy={copy} />
      ))}
    </SettingsSection>
  );
}

const NOWHERE = Atom.make(false);
