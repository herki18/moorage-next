/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import {
  type MoorageInstructions,
  type MoorageInstructionsOwner,
  type MoorageInstructionsVersion,
  MOORAGE_INSTRUCTIONS_MAX_BYTES,
  moorageInstructionsBytes,
  moorageInstructionsText,
} from "@t3tools/contracts/moorageInstructions";
import { useLocation } from "@tanstack/react-router";
import { HistoryIcon } from "lucide-react";
import { useId, useState } from "react";

import { SettingsSection } from "~/components/settings/settingsLayout";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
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
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { cn } from "~/lib/utils";
import { ArtifactAge } from "../artifacts/ArtifactAge";
import { InstructionsText } from "./InstructionsText";
import { saveInstructions, useInstructions, useInstructionsVersion } from "./instructions";
import { useMayChangeProducts } from "./store";

interface Draft {
  readonly text: string;
  /** The version it was written from, so a newer text is never overwritten unseen. */
  readonly base: number;
}

// Kept while the app is open, so leaving the page doesn't lose what was written.
const drafts = new Map<string, Draft>();

const NUMBER = new Intl.NumberFormat("en-GB");

function Saved({ version }: { readonly version: MoorageInstructionsVersion }) {
  return (
    <>
      {version.by.type === "agent" ? (version.by.name ?? "An agent") : (version.by.name ?? "You")}
      {", "}
      <ArtifactAge at={new Date(version.at).toISOString()} full />
    </>
  );
}

function VersionsDialog({
  owner,
  current,
  open,
  onOpenChange,
  onBringBack,
}: {
  readonly owner: MoorageInstructionsOwner;
  readonly current: MoorageInstructions;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** Resolves with why it was not brought back, or null. */
  readonly onBringBack: (text: string) => Promise<string | null>;
}) {
  const mayChange = useMayChangeProducts();
  const [picked, setPicked] = useState<number | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const shown = picked ?? current.versions[1]?.version ?? current.version;
  const read = useInstructionsVersion(owner, open ? shown : null);
  const text = read.data?.text ?? null;
  const bringBack = async () => {
    if (text === null) return;
    const refused = await onBringBack(text);
    setProblem(refused);
    if (refused === null) onOpenChange(false);
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>Earlier versions</DialogTitle>
          <DialogDescription>
            Bringing one back saves it as the newest version. Nothing is lost.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4 sm:flex-row">
            <ul className="flex max-h-40 shrink-0 flex-col gap-0.5 overflow-y-auto sm:max-h-96 sm:w-52">
              {current.versions.map((version) => (
                <li key={version.version}>
                  <button
                    type="button"
                    aria-pressed={version.version === shown}
                    className={cn(
                      "flex w-full cursor-pointer flex-col rounded-md px-2.5 py-1.5 text-left outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      version.version === shown && "bg-accent",
                    )}
                    onClick={() => {
                      setPicked(version.version);
                      setProblem(null);
                    }}
                  >
                    <span className="text-sm">
                      Version {version.version}
                      {version.version === current.version ? " (in use)" : ""}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      <Saved version={version} />
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            <div className="min-w-0 flex-1">
              {text === null ? (
                <p className="text-sm text-muted-foreground" role="status">
                  {read.error ?? "Reading it…"}
                </p>
              ) : (
                <InstructionsText text={text} className="max-h-96" />
              )}
            </div>
          </div>
          {problem === null ? null : (
            <p role="alert" className="pt-3 text-sm text-destructive-foreground">
              {problem}
            </p>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" variant="outline" onClick={() => onOpenChange(false)}>
            Close
          </Button>
          <Button
            size="sm"
            disabled={!mayChange || text === null || shown === current.version}
            onClick={() => void bringBack()}
          >
            Bring back version {shown}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** What agents are told in every thread of a Product or Project: write it, and see what it was. */
export function InstructionsSection({
  kind,
  slug,
  description,
}: MoorageInstructionsOwner & { readonly description: string }) {
  const owner = { kind, slug };
  const id = `${kind}-instructions`;
  const statusId = useId();
  const mayChange = useMayChangeProducts();
  const found = useLocation({ select: (location) => location.hash === id });
  const read = useInstructions(owner);
  const [draft, showDraft] = useState(() => drafts.get(`${id}:${slug}`) ?? null);
  const [answer, setAnswer] = useState<MoorageInstructions | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [versionsOpen, setVersionsOpen] = useState(false);

  // The answer to a save is there before the list is read again.
  const current =
    answer !== null && answer.version > (read.data?.version ?? -1) ? answer : read.data;
  const setDraft = (next: Draft | null) => {
    if (next === null) drafts.delete(`${id}:${slug}`);
    else drafts.set(`${id}:${slug}`, next);
    showDraft(next);
  };

  const text = draft?.text ?? current?.text ?? "";
  const left = MOORAGE_INSTRUCTIONS_MAX_BYTES - moorageInstructionsBytes(text);
  const changed =
    draft !== null && current !== null && moorageInstructionsText(draft.text) !== current.text;
  const newer = changed && current.version > draft.base ? current : null;

  const store = async (next: string, base: number) => {
    setSaving(true);
    const sent = await saveInstructions(owner, next, base);
    setSaving(false);
    if ("problem" in sent) return sent;
    setAnswer(sent.value);
    return null;
  };
  const save = async () => {
    if (draft === null) return;
    const refused = await store(draft.text, draft.base);
    if (refused === null) setDraft(null);
    // The newer text shows beside this one once it is read, and says it better.
    const tag = (refused?.error as { readonly _tag?: string } | undefined)?._tag;
    setProblem(tag === "MoorageInstructionsChangedError" ? null : (refused?.problem ?? null));
    if (refused !== null) read.refresh();
  };

  return (
    <SettingsSection title="Instructions for agents" description={description}>
      <div className="flex flex-col gap-2 px-3 py-3 sm:px-4">
        {read.tooOld ? (
          <p className="text-sm text-muted-foreground">
            The server that keeps products is too old for this. Update it first.
          </p>
        ) : current === null ? (
          <p className="text-sm text-muted-foreground" role="status">
            {read.error ?? "Reading them…"}
          </p>
        ) : (
          <>
            <Textarea
              id={id}
              rows={6}
              autoFocus={found}
              readOnly={!mayChange || saving}
              aria-label={`Instructions of this ${kind}`}
              aria-describedby={statusId}
              aria-invalid={left < 0 || problem !== null}
              placeholder={
                kind === "product"
                  ? "For example: Write for people who have never used the product. Ask before adding a dependency."
                  : "For example: Run the tests before you say something works. Never edit the generated files."
              }
              value={text}
              onChange={(event) => {
                const next = event.target.value;
                setProblem(null);
                setDraft(
                  next === current.text && (draft?.base ?? current.version) === current.version
                    ? null
                    : { text: next, base: draft?.base ?? current.version },
                );
              }}
              onKeyDown={(event) => {
                // Escape closes Settings, which would look like the text was thrown away.
                if (event.key === "Escape" && changed) event.stopPropagation();
              }}
            />
            {newer === null ? null : (
              <Alert variant="warning">
                <AlertTitle>Another text was saved while you were writing</AlertTitle>
                <AlertDescription>
                  <p>
                    Saved <ArtifactAge at={new Date(newer.versions[0]!.at).toISOString()} full />.
                    Yours is still above, not saved yet.
                  </p>
                  <InstructionsText text={newer.text} className="max-h-48 text-foreground" />
                  <div className="flex flex-wrap gap-2">
                    <Button size="xs" variant="outline" onClick={() => setDraft(null)}>
                      Use this one
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => setDraft({ text, base: newer.version })}
                    >
                      Keep mine
                    </Button>
                  </div>
                </AlertDescription>
              </Alert>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <p
                id={statusId}
                role={left < 0 || problem !== null ? "alert" : undefined}
                className={cn(
                  "min-w-0 flex-1 basis-60 text-xs wrap-anywhere text-muted-foreground tabular-nums",
                  (left < 0 || problem !== null) && "text-destructive-foreground",
                )}
              >
                {problem ??
                  (left < 0
                    ? `${NUMBER.format(-left)} characters too long. Models would get it cut short.`
                    : `${NUMBER.format(left)} characters left. The model's provider gets this text, so leave out passwords and keys.`)}
              </p>
              {current.versions.length > 1 ? (
                <Button size="sm" variant="ghost-muted" onClick={() => setVersionsOpen(true)}>
                  <HistoryIcon />
                  Earlier versions
                </Button>
              ) : null}
              {changed ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={saving}
                  onClick={() => {
                    setDraft(null);
                    setProblem(null);
                  }}
                >
                  Cancel
                </Button>
              ) : null}
              <Button
                size="sm"
                disabled={!changed || !mayChange || saving || left < 0 || newer !== null}
                onClick={() => void save()}
              >
                Save
              </Button>
            </div>
            <VersionsDialog
              owner={owner}
              current={current}
              open={versionsOpen}
              onOpenChange={setVersionsOpen}
              onBringBack={async (earlier) => {
                const refused = await store(earlier, current.version);
                if (refused !== null) return refused.problem;
                toastManager.add({
                  type: "success",
                  title: "Brought back as the newest version",
                });
                return null;
              }}
            />
          </>
        )}
      </div>
    </SettingsSection>
  );
}
