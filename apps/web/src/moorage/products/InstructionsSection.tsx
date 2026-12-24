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
import { useId, useRef, useState } from "react";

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
import { InstructionsSuggestions } from "./InstructionsSuggestions";
import { InstructionsText } from "./InstructionsText";
import { saveInstructions, useInstructions, useInstructionsVersion } from "./instructions";
import { useMayChangeProducts } from "./store";

interface Draft {
  readonly text: string;
  /**
   * The version it was written from, and when that was saved, so a newer text is never overwritten
   * unseen. The time tells it from the same version of another Product that got the name since.
   */
  readonly base: number;
  readonly baseAt: number | null;
}

// Kept while the app is open, so leaving the page doesn't lose what was written.
const drafts = new Map<string, Draft>();

const NUMBER = new Intl.NumberFormat("en-GB");
const savedAt = ({ versions }: MoorageInstructions) => versions[0]?.at ?? null;
const startedFrom = (current: MoorageInstructions, text: string): Draft => ({
  text,
  base: current.version,
  baseAt: savedAt(current),
});

/** When it was saved, and by whom where the server knows a name. */
function Saved({ version }: { readonly version: MoorageInstructionsVersion }) {
  return (
    <>
      {version.by.name === null ? null : `${version.by.name}, `}
      <ArtifactAge at={new Date(version.at).toISOString()} full />
    </>
  );
}

/** Its own part, so it holds the versions there were when it was opened: none moves while you read. */
function Versions({
  owner,
  opened,
  onClose,
  onBringBack,
}: {
  readonly owner: MoorageInstructionsOwner;
  readonly opened: MoorageInstructions;
  readonly onClose: () => void;
  /** Resolves with why it was not brought back, or null. */
  readonly onBringBack: (text: string, from: MoorageInstructions) => Promise<string | null>;
}) {
  const mayChange = useMayChangeProducts();
  const [current] = useState(opened);
  const [shown, setShown] = useState(current.versions[1]?.version ?? current.version);
  const [problem, setProblem] = useState<string | null>(null);
  const read = useInstructionsVersion(owner, shown);
  const text = read.data?.text ?? null;
  const bringBack = async () => {
    if (text === null) return;
    const refused = await onBringBack(text, current);
    setProblem(refused);
    if (refused === null) onClose();
  };
  return (
    <>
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
                    setShown(version.version);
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
        <Button size="sm" variant="outline" onClick={onClose}>
          Close
        </Button>
        <Button
          size="sm"
          disabled={!mayChange || text === null || text === current.text}
          onClick={() => void bringBack()}
        >
          Bring back version {shown}
        </Button>
      </DialogFooter>
    </>
  );
}

function Editor({
  owner,
  draftKey,
  read,
  refresh,
}: {
  readonly owner: MoorageInstructionsOwner;
  readonly draftKey: string;
  readonly read: MoorageInstructions;
  readonly refresh: () => void;
}) {
  const { kind } = owner;
  const id = `${kind}-instructions`;
  const statusId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const mayChange = useMayChangeProducts();
  const found = useLocation({ select: (location) => location.hash === id });
  const [draft, showDraft] = useState(() => drafts.get(draftKey) ?? null);
  const [answer, setAnswer] = useState<MoorageInstructions | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [versionsOpen, setVersionsOpen] = useState(false);

  // The answer to a save is there before the server is asked again.
  const current = answer !== null && (savedAt(answer) ?? 0) > (savedAt(read) ?? 0) ? answer : read;
  const setDraft = (next: Draft | null) => {
    if (next === null) drafts.delete(draftKey);
    else drafts.set(draftKey, next);
    showDraft(next);
    setProblem(null);
    setSaved(false);
  };

  const text = draft?.text ?? current.text;
  const left = MOORAGE_INSTRUCTIONS_MAX_BYTES - moorageInstructionsBytes(text);
  const changed = draft !== null && moorageInstructionsText(draft.text) !== current.text;
  const newer =
    changed && (draft.base !== current.version || draft.baseAt !== savedAt(current))
      ? current
      : null;
  const wrong = left < 0 || (problem !== null && newer === null);

  const store = async (next: string, base: number) => {
    const sent = await saveInstructions(owner, next, base);
    if ("problem" in sent) {
      refresh();
      return sent.problem;
    }
    setAnswer(sent.value);
    return null;
  };
  const save = async () => {
    if (draft === null) return;
    setSaving(true);
    const refused = await store(draft.text, draft.base);
    setSaving(false);
    setProblem(refused);
    if (refused !== null) return;
    setSaved(true);
    // On a slow connection the page may have been left and more written since.
    if (drafts.get(draftKey) === draft) drafts.delete(draftKey);
    showDraft((now) => (now === draft ? null : now));
  };

  return (
    <div ref={panel} tabIndex={-1} className="flex flex-col gap-2 px-3 py-3 outline-none sm:px-4">
      <InstructionsSuggestions
        current={current}
        suggestions={read.suggestions}
        onDecided={(now) => {
          setAnswer(now);
          refresh();
          // The button that was pressed is gone.
          panel.current?.focus();
        }}
        onRefused={refresh}
      />
      <Textarea
        ref={field}
        id={id}
        rows={6}
        autoFocus={found}
        readOnly={!mayChange || saving}
        aria-label={`Instructions of this ${kind}`}
        aria-describedby={statusId}
        aria-invalid={wrong}
        placeholder={
          kind === "product"
            ? "For example: Write for people who have never used the product. Ask before adding a dependency."
            : "For example: Run the tests before you say something works. Never edit the generated files."
        }
        value={text}
        onChange={(event) => {
          const next = event.target.value;
          if (newer === null && next === current.text) setDraft(null);
          else setDraft(draft === null ? startedFrom(current, next) : { ...draft, text: next });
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
            {newer.versions[0] === undefined ? null : (
              <p>
                Saved <Saved version={newer.versions[0]} />. Yours is still above, not saved yet.
              </p>
            )}
            <InstructionsText text={newer.text} className="max-h-48 text-foreground" />
            <div className="flex flex-wrap gap-2">
              <Button
                size="xs"
                variant="outline"
                onClick={() => {
                  setDraft(null);
                  field.current?.focus();
                }}
              >
                Use this one
              </Button>
              <Button
                size="xs"
                variant="outline"
                onClick={() => {
                  setDraft(startedFrom(newer, text));
                  field.current?.focus();
                }}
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
          role={wrong ? "alert" : "status"}
          className={cn(
            "min-w-0 flex-1 basis-60 text-xs wrap-anywhere text-muted-foreground tabular-nums",
            wrong && "text-destructive-foreground",
          )}
        >
          {left < 0
            ? `About ${NUMBER.format(-left)} characters too long. Models would get it cut short.`
            : problem !== null && newer === null
              ? problem
              : saved
                ? "Saved. Threads get it with their next message."
                : `Room for about ${NUMBER.format(left)} more characters. The model's provider gets this text, so leave out passwords and keys.`}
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
              field.current?.focus();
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
      <Dialog open={versionsOpen} onOpenChange={setVersionsOpen}>
        <DialogPopup className="max-w-3xl">
          <DialogHeader>
            <DialogTitle>Earlier versions</DialogTitle>
            <DialogDescription>
              Bringing one back saves it as the newest version. Nothing is lost.
            </DialogDescription>
          </DialogHeader>
          <Versions
            owner={owner}
            opened={current}
            onClose={() => setVersionsOpen(false)}
            onBringBack={async (earlier, from) => {
              const refused = await store(earlier, from.version);
              if (refused === null)
                toastManager.add({ type: "success", title: "Brought back as the newest version" });
              return refused;
            }}
          />
        </DialogPopup>
      </Dialog>
    </div>
  );
}

/** What agents are told in every thread of a Product or Project: write it, and see what it was. */
export function InstructionsSection({
  kind,
  slug,
  description,
}: MoorageInstructionsOwner & { readonly description: string }) {
  const owner = { kind, slug };
  const { data, error, environmentId, tooOld, refresh } = useInstructions(owner);
  const draftKey = `${environmentId}:${kind}:${slug}`;
  return (
    <SettingsSection title="Instructions for agents" description={description}>
      {data === null ? (
        <p className="px-3 py-3 text-sm text-muted-foreground sm:px-4" role="status">
          {tooOld
            ? "The server that keeps products is too old for this. Update it first."
            : (error ?? "Reading them…")}
        </p>
      ) : (
        <Editor key={draftKey} owner={owner} draftKey={draftKey} read={data} refresh={refresh} />
      )}
    </SettingsSection>
  );
}
