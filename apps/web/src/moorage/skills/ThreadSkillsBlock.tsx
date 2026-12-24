import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { skillModeLabel, skillTargetLabel } from "@t3tools/client-runtime/moorage-skills";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { MoorageThreadSkills } from "@t3tools/contracts/moorageSkills";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import { ArrowRightIcon, BookOpenIcon, ChevronRightIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import { ThreadDetailsControl } from "~/components/chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "~/components/chat/ThreadDetailsSection";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
} from "~/components/chat/threadDetailsPanelStyles";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { useProject } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { environmentThreadShells } from "~/state/threads";
import { ArtifactAge } from "../artifacts/ArtifactAge";
import { useProductsState } from "../products/store";
import { ownSkillsOf, sameSkillName, skillsPageOf } from "./agentSkills";
import { useAnswersThreadSkills, useSkillsHome, useThreadSkills } from "./data";
import { KeepsNoSkills, OwnSkillName } from "./OwnSkill";
import { Problem } from "./SkillFields";
import { skillsOfThread, type SkillOfThread } from "./skillPlaces";

/** What its agent has by itself in the thread's folder. */
function useOwnSkills(threadRef: ScopedThreadRef, managed: MoorageThreadSkills | null) {
  const shell = useAtomValue(environmentThreadShells.threadShellAtom(threadRef));
  const project = useProject(
    shell === null ? null : scopeProjectRef(threadRef.environmentId, shell.projectId),
  );
  const providers = useAtomValue(serverEnvironment.providersValueAtom(threadRef.environmentId));
  const folder = shell?.worktreePath ?? project?.workspaceRoot;
  if (folder === undefined || shell === null || managed === null) return [];
  return ownSkillsOf(
    (providers ?? []).filter(({ instanceId }) => instanceId === shell.providerInstanceId),
    folder,
    managed,
  );
}

function VersionText({ skill, started }: { skill: SkillOfThread; started: boolean }) {
  const gt = useGT();
  const { given, next } = skill;
  if (next === null) return gt`version ${{ version: given }}, gone with your next message`;
  if (!started || given === next.effectiveRev) return gt`version ${{ version: next.effectiveRev }}`;
  return given === null
    ? gt`version ${{ version: next.effectiveRev }}, with your next message`
    : gt`version ${{ version: given }}, and ${{ next: next.effectiveRev }} with your next message`;
}

function SkillsOfThread({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const { products } = useProductsState();
  const { keepsSkills } = useSkillsHome();
  const { data, error, refresh } = useThreadSkills(threadRef.environmentId, {
    threadId: threadRef.threadId,
  });
  const own = useOwnSkills(threadRef, data);
  if (data === null)
    return (
      <DialogPanel>
        {error === null ? (
          <p role="status" className="py-4 text-sm text-muted-foreground">
            <T>Loading skills…</T>
          </p>
        ) : (
          <div className="flex flex-col items-start gap-2 py-2">
            <Problem text={error} />
            <Button size="sm" variant="outline" onClick={refresh}>
              <T>Try again</T>
            </Button>
          </div>
        )}
      </DialogPanel>
    );

  const { kept, projects, copy, given } = data;
  const rows = skillsOfThread(data);
  const started = given !== null;
  const changes = rows.some((row) => row.given !== (row.next?.effectiveRev ?? null));
  return (
    <>
      <DialogPanel>
        <div className="flex flex-col gap-6 text-sm">
          <section aria-labelledby="thread-skills-managed" className="flex flex-col gap-3">
            <h3 id="thread-skills-managed" className="font-medium">
              <T context="where a thread's skills come from">From Moorage</T>
            </h3>
            {error === null ? null : (
              <p role="status" className="text-xs text-warning-foreground">
                <T>
                  This may be out of date: <Var>{error}</Var>
                </T>
              </p>
            )}
            <p className="text-muted-foreground">
              {!kept ? (
                <KeepsNoSkills />
              ) : projects.length === 0 ? (
                <T>
                  No project here has this thread's repository, so its agent gets no skills from
                  Moorage.
                </T>
              ) : rows.length === 0 ? (
                <T>No skill is on for this thread's project.</T>
              ) : !started ? (
                <T>This thread's agent gets these with your next message.</T>
              ) : changes ? (
                <T>
                  What this thread's agent worked with in its last turn, and what changes with your
                  next message.
                </T>
              ) : (
                <T>What this thread's agent works with.</T>
              )}
            </p>
            {copy === null ? null : (
              <p className="text-muted-foreground">
                <T>
                  They are a copy from{" "}
                  <Var>
                    <bdi className="font-medium text-foreground">{copy.from}</bdi>
                  </Var>
                  , confirmed{" "}
                  <Var>
                    <ArtifactAge at={new Date(copy.confirmedAt).toISOString()} full />
                  </Var>
                  .
                </T>
              </p>
            )}
            {rows.length === 0 ? null : (
              <ul className="divide-y rounded-lg border">
                {rows.map((row) => {
                  const { name, next } = row;
                  const label = <span className="font-mono font-medium wrap-anywhere">{name}</span>;
                  return (
                    <li key={name} className="flex flex-col gap-1 px-3 py-2.5">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        {keepsSkills ? (
                          <Link
                            {...skillsPageOf(projects, name)}
                            className="underline-offset-2 hover:underline"
                          >
                            {label}
                          </Link>
                        ) : (
                          label
                        )}
                        {next?.mode === "on_request" ? (
                          <Badge size="sm" variant="info">
                            {skillModeLabel(next.mode, m)}
                          </Badge>
                        ) : null}
                        <span className="ms-auto text-xs text-muted-foreground">
                          <VersionText skill={row} started={started} />
                        </span>
                      </div>
                      {next === null ? null : (
                        <p dir="auto" className="line-clamp-2 text-xs text-muted-foreground">
                          {next.description}
                        </p>
                      )}
                      {next === null ? null : (
                        <p className="text-xs text-muted-foreground">
                          {gt`Set for ${{ place: skillTargetLabel(next.sourceTarget, products, m) }}`}
                          {next.stalePin ? (
                            <>
                              . {gt`Stays at this version; ${{ version: next.headRev }} is newer`}
                            </>
                          ) : null}
                        </p>
                      )}
                      {next !== null && own.some((one) => sameSkillName(one.name, name)) ? (
                        <p className="flex items-start gap-1.5 text-xs text-warning-foreground">
                          <TriangleAlertIcon aria-hidden className="mt-px size-3.5 shrink-0" />
                          <span>
                            {gt`Its agent has a skill of its own with this name. Write $moorage:${{ name }} for this one.`}
                          </span>
                        </p>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
          {own.length === 0 ? null : (
            <section aria-labelledby="thread-skills-own" className="flex flex-col gap-3">
              <h3 id="thread-skills-own" className="font-medium">
                <T>The agent's own</T>
              </h3>
              <ul className="divide-y rounded-lg border">
                {own.map((skill) => (
                  <li
                    key={`${skill.kind}:${skill.name}`}
                    className="flex flex-col gap-1 px-3 py-2.5"
                  >
                    <OwnSkillName skill={skill} />
                    {skill.description === "" ? null : (
                      <p dir="auto" className="line-clamp-2 text-xs text-muted-foreground">
                        {skill.description}
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </DialogPanel>
      {keepsSkills ? (
        <DialogFooter>
          <Button size="sm" variant="outline" render={<Link {...skillsPageOf(projects)} />}>
            <T>Open Skills</T>
            <ArrowRightIcon />
          </Button>
        </DialogFooter>
      ) : null}
    </>
  );
}

/** Which managed skills the thread's agent gets, as a row of T3 Code's details card. */
export function ThreadSkillsBlock({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { home, products } = useProductsState();
  const answers = useAnswersThreadSkills(threadRef.environmentId);
  // Nothing to say where nobody uses Products.
  if (!answers || home.server === null || products.length === 0) return null;
  return (
    <ThreadDetailsSection
      headingId="thread-details-skills-heading"
      title={gt`Skills`}
      showHeading={false}
    >
      <ThreadDetailsControl variant="ghost" size="sm" onClick={() => setOpen(true)}>
        <BookOpenIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
        <span className="min-w-0 flex-1 truncate">
          <T>Skills</T>
        </span>
        <ChevronRightIcon aria-hidden className={THREAD_DETAILS_PANEL_CHEVRON_CLASS} />
      </ThreadDetailsControl>
      {/* The skills are read by what the window holds, so only while it is open. */}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup className="max-w-xl">
          <DialogHeader>
            <DialogTitle>
              <T>Skills of this thread</T>
            </DialogTitle>
            <DialogDescription>
              <T>From Moorage, and what its agent has by itself.</T>
            </DialogDescription>
          </DialogHeader>
          <SkillsOfThread threadRef={threadRef} />
        </DialogPopup>
      </Dialog>
    </ThreadDetailsSection>
  );
}
