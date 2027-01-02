import { useAtomValue } from "@effect/atom-react";
import { skillModeLabel, skillTargetLabel } from "@t3tools/client-runtime/moorage-skills";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { BookOpenIcon } from "lucide-react";

import { useProviderWorkspaceSnapshotRefresh } from "~/components/chat/useProviderWorkspaceSnapshotRefresh";
import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { serverEnvironment } from "~/state/server";
import { useProducts } from "../products/store";
import { ownSkillsOf, sameSkillName, skillsPageOf } from "./agentSkills";
import { useSkillsHome, useThreadSkills } from "./data";
import { KeepsNoSkills, OwnSkillName } from "./OwnSkill";
import { SkillsWithoutDescription } from "./SkillFields";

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
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? [];
  const { data, error, loading, refresh } = useThreadSkills(environmentId, { projectId });
  const managed = data?.skills ?? [];
  const own = ownSkillsOf(providers, folder, data);
  const noneManaged = data !== null && managed.length === 0;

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
                  {keepsSkills ? (
                    <>
                      {" "}
                      <Link
                        {...skillsPageOf(data?.projects ?? [], skill.name)}
                        className="underline underline-offset-2"
                      >
                        <T>Hide theirs, under “Where it is on”</T>
                      </Link>
                    </>
                  ) : null}
                </span>
              ) : null}
            </>
          }
        />
      ))}
      <SkillsWithoutDescription
        className="px-4 py-3"
        skills={managed
          .filter(({ mode }) => mode === "listed")
          .map(({ name, description, effectiveRev, scope }) => ({
            name,
            description,
            rev: effectiveRev,
            scope: scope.kind,
          }))}
      />
      {noneManaged ? (
        <SettingsRow
          title={<T>No skills from Moorage</T>}
          description={
            !data.kept ? (
              <KeepsNoSkills />
            ) : data.projects.length === 0 ? (
              <T>
                This project's repository belongs to no product, so its agents get none from
                Moorage.
              </T>
            ) : (
              <T>No skill is on for this project.</T>
            )
          }
        />
      ) : null}
      {own.map((skill) => (
        <SettingsRow
          key={`${skill.kind}:${skill.name}`}
          title={<OwnSkillName skill={skill} />}
          description={
            <>
              {skill.description === "" ? null : (
                <span className="line-clamp-2" dir="auto">
                  {skill.description}
                </span>
              )}
              <span className="block">{skill.agents.join(", ")}</span>
            </>
          }
        />
      ))}
      {managed.length + own.length === 0 && !noneManaged && !loading && error === null ? (
        <SettingsRow title={<T>No skills</T>} />
      ) : null}
    </SettingsSection>
  );
}
