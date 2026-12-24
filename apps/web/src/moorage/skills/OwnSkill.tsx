import type { ProviderSkillSourceKind } from "@t3tools/client-runtime/providerSkills";
import { msg, T, useMessages, type Msg } from "gt-react";

import { Badge } from "~/components/ui/badge";
import type { OwnSkill } from "./agentSkills";

const KIND_LABELS: Record<ProviderSkillSourceKind, string | Msg> = {
  moorage: msg({ context: "where an agent's skill comes from" })`Moorage`,
  app: msg({ context: "where an agent's skill comes from" })`Plugin`,
  repo: msg({ context: "where an agent's skill comes from" })`Repository`,
  project: msg({ context: "where an agent's skill comes from" })`Repository`,
  personal: msg({ context: "where an agent's skill comes from" })`Personal`,
  system: msg({ context: "where an agent's skill comes from" })`Built in`,
  other: msg({ context: "where an agent's skill comes from" })`Agent`,
};

/** A skill an agent has by itself, and where from. */
export function OwnSkillName({ skill: { name, kind } }: { readonly skill: OwnSkill }) {
  const m = useMessages();
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <span className="font-mono wrap-anywhere">{name}</span>
      <Badge size="sm" variant="secondary">
        {m(KIND_LABELS[kind])}
      </Badge>
    </span>
  );
}

/** Why no agent on a computer gets a skill from Moorage, whatever its projects are. */
export const KeepsNoSkills = () => (
  <T>
    This computer has no skills to give: it keeps none itself and has no copy from the server that
    keeps yours.
  </T>
);
