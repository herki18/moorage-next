import { useAtomValue } from "@effect/atom-react";
import { skillModeLabel, skillTargetLabel } from "@t3tools/client-runtime/moorage-skills";
import type { ProviderSkillSourceKind } from "@t3tools/client-runtime/providerSkills";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { Link } from "@tanstack/react-router";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";
import { BookOpenIcon } from "lucide-react";

import { useProviderWorkspaceSnapshotRefresh } from "~/components/chat/useProviderWorkspaceSnapshotRefresh";
import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { serverEnvironment } from "~/state/server";
import { useProducts } from "../products/store";
import { ownSkillsOf, sameSkillName, skillsPageOf } from "./agentSkills";
import { useAnswersThreadSkills, useSkillsHome, useThreadSkills } from "./data";

const KIND_LABELS: Record<ProviderSkillSourceKind, string | Msg> = {
  moorage: msg({ context: "where an agent's skill comes from" })`Moorage`,
  app: msg({ context: "where an agent's skill comes from" })`Plugin`,
  repo: msg({ context: "where an agent's skill comes from" })`Repository`,
  project: msg({ context: "where an agent's skill comes from" })`Repository`,
  personal: msg({ context: "where an agent's skill comes from" })`Personal`,
  system: msg({ context: "where an agent's skill comes from" })`Built in`,
  other: msg({ context: "where an agent's skill comes from" })`Agent`,
};

/** Some agents list skills folder by folder, and are asked for this folder while the page is open. */
function FolderScan(input: {
  readonly environmentId: EnvironmentId;
  readonly gitCwd: string;
  readonly instanceId: ProviderInstanceId;
}) {
  useProviderWorkspaceSnapshotRefresh(input);
  return null;
}

/** Every skill a new thread in a project starts with: the managed ones, then the agents' own. */
export function ProjectSkillsSection({
  environmentId,
  projectId,
  folder,
  named,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly folder: string;
  /** Says which folder it is about, where the page shows several. */
  readonly named: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const products = useProducts();
  const { keepsSkills } = useSkillsHome();
  const answers = useAnswersThreadSkills(environmentId);
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? [];
  const { data, error, loading, refresh } = useThreadSkills(environmentId, { projectId });
  const managed = data?.skills ?? [];
  const own = ownSkillsOf(providers, folder, data);

  return (
    <SettingsSection
      id={named ? `project-skills-${projectId}` : "project-skills"}
      title={gt`Skills`}
      description={
        <>
          <T>What a new thread in this project starts with.</T>
          {named ? <span className="block truncate font-mono text-xs">{folder}</span> : null}
        </>
      }
      headerAction={
        keepsSkills ? (
          <Button
            size="sm"
            variant="outline"
            render={<Link {...skillsPageOf(data?.projects ?? [])} />}
          >
            <BookOpenIcon aria-hidden />
            <T>Open Skills</T>
          </Button>
        ) : null
      }
    >
      {providers
        .filter(({ enabled }) => enabled)
        .map(({ instanceId }) => (
          <FolderScan
            key={instanceId}
            environmentId={environmentId}
            gitCwd={folder}
            instanceId={instanceId}
          />
        ))}
      {loading ? <SettingsRow role="status" title={<T>Loading skills…</T>} /> : null}
      {error === null ? null : (
        <SettingsRow
          title={<T>The managed skills could not be read</T>}
          description={<span role="alert">{error}</span>}
          control={
            <Button size="sm" variant="outline" onClick={refresh}>
              <T>Try again</T>
            </Button>
          }
        />
      )}
      {managed.map((skill) => (
        <SettingsRow
          key={`moorage:${skill.name}`}
          title={
            <span className="inline-flex flex-wrap items-center gap-2">
              <span className="font-mono">{skill.name}</span>
              <Badge size="sm" variant="info">
                {gt`Moorage, version ${{ version: skill.effectiveRev }}`}
              </Badge>
              {skill.mode === "on_request" ? (
                <Badge size="sm" variant="outline">
                  {skillModeLabel(skill.mode, m)}
                </Badge>
              ) : null}
            </span>
          }
          description={
            <>
              <span className="block" dir="auto">
                {skill.description}
              </span>
              <span className="block">
                {gt`Set for ${{ place: skillTargetLabel(skill.sourceTarget, products, m) }}`}
              </span>
              {own.some(({ name }) => sameSkillName(name, skill.name)) ? (
                <span className="block text-warning-foreground">
                  {gt`Agents here also have their own skill with this name. Write $moorage:${{ name: skill.name }} for this one.`}
                </span>
              ) : null}
            </>
          }
        />
      ))}
      {own.map(({ name, kind, description, agents }) => (
        <SettingsRow
          key={`${kind}:${name}`}
          title={
            <span className="inline-flex flex-wrap items-center gap-2">
              <span className="font-mono">{name}</span>
              <Badge size="sm" variant="secondary">
                {m(KIND_LABELS[kind])}
              </Badge>
            </span>
          }
          description={
            <>
              {description === "" ? null : (
                <span className="line-clamp-2" dir="auto">
                  {description}
                </span>
              )}
              <span className="block">{agents.join(", ")}</span>
            </>
          }
        />
      ))}
      {managed.length + own.length === 0 && !loading && error === null ? (
        <SettingsRow
          title={<T>No skills</T>}
          description={
            answers && data?.projects.length === 0 ? (
              <T>
                This project's repository belongs to no product, so its agents get none from
                Moorage.
              </T>
            ) : undefined
          }
        />
      ) : null}
    </SettingsSection>
  );
}
