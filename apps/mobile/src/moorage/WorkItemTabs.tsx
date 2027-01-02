/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { StackActions, useNavigation } from "@react-navigation/native";
import {
  countUnder,
  newestNote,
  rowsUnder,
  shortNote,
  workEventTitle,
  workEventWords,
  type ProjectEntry,
  type Proof,
  type WorkEvent,
  type WorkRow,
} from "@t3tools/client-runtime/moorage-work-shapes";
import { useState, type ReactNode } from "react";
import { Alert, Pressable, View } from "react-native";

import { SymbolView } from "../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../components/ui/AppText";
import { Button } from "../components/ui/Button";
import { SegmentedControl } from "../components/ui/SegmentedControl";
import { tryOpenWebLink } from "../lib/openExternalUrl";
import { ago, WorkRowView } from "./WorkRows";
import { WorkText } from "./WorkText";
import { STATE_COLOR } from "./work";
import { addItemNote, useMayChangeWork } from "./workServer";

/** Shows what a change said when it was not kept. */
export const told = (problem: string | null) => {
  if (problem !== null) Alert.alert("Not saved", problem);
  return problem === null;
};

function Section({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <View className="gap-1.5 px-5 pt-5">
      <Text className="text-xs font-t3-medium text-foreground-muted">{label}</Text>
      {children}
    </View>
  );
}

function Lines({
  label,
  lines,
  own,
  proofs,
  repository = "",
}: {
  readonly label: string;
  readonly lines: ReadonlyArray<string>;
  readonly own: number;
  /** Each line's own, where the lines say whether they are proved. */
  readonly proofs?: ReadonlyArray<Proof | undefined> | undefined;
  readonly repository?: string;
}) {
  if (lines.length === 0) return null;
  return (
    <Section label={label}>
      {lines.map((line, index) => (
        <View key={line} className="flex-row gap-2.5 pb-1">
          <Text className="w-5 text-right text-sm tabular-nums text-foreground-muted">
            {index + 1}
          </Text>
          <View className="min-w-0 flex-1 gap-1">
            <WorkText text={line} own={own} />
            {proofs ? <ProofLine proof={proofs[index]} repository={repository} /> : null}
          </View>
        </View>
      ))}
    </Section>
  );
}

interface NoteDraft {
  readonly text: string;
  readonly sending: boolean;
}

/** The draft is the whole item's, so it stays while another tab is open. */
function NoteSection({
  row,
  draft,
  setDraft,
}: {
  readonly row: WorkRow;
  readonly draft: NoteDraft;
  readonly setDraft: (draft: NoteDraft) => void;
}) {
  const { text, sending } = draft;
  return (
    <Section label="Add a note">
      <TextInput
        accessibilityLabel="A note"
        placeholder="A note on its history"
        multiline
        value={text}
        onChangeText={(next) => setDraft({ text: next, sending })}
        editable={!sending}
        className="min-h-16 rounded-lg border border-border px-3 py-2 text-base text-foreground"
      />
      {text.trim() === "" ? null : (
        <Button
          label="Add note"
          disabled={sending}
          onPress={() => {
            setDraft({ text, sending: true });
            void addItemNote(row, text).then((problem) =>
              setDraft({ text: told(problem) ? "" : text, sending: false }),
            );
          }}
        />
      )}
    </Section>
  );
}

const Empty = ({ children }: { readonly children: string }) => (
  <Text className="px-5 pt-5 text-sm text-foreground-muted">{children}</Text>
);

function proofName(proof: Proof) {
  switch (proof.kind) {
    case "commit":
      return `commit ${proof.id.slice(0, 8)}`;
    case "pull-request":
      return `pull request ${proof.number}`;
    case "picture":
      return "a picture";
    case "test":
      return `the test “${proof.name}”`;
  }
}

function ProofLine({
  proof,
  repository,
}: {
  readonly proof: Proof | undefined;
  /** Where a commit opens, as `github.com/owner/name`. */
  readonly repository: string;
}) {
  if (proof === undefined) return <Text className="text-sm text-foreground-muted">Not proved</Text>;
  const path =
    proof.kind === "commit"
      ? `commit/${proof.id}`
      : proof.kind === "pull-request"
        ? `pull/${proof.number}`
        : null;
  const opens = path !== null && repository !== "";
  return (
    <Pressable
      accessibilityRole={opens ? "link" : undefined}
      disabled={!opens}
      hitSlop={8}
      onPress={() => void tryOpenWebLink(`https://${repository}/${path}`)}
      className="flex-row items-center gap-1.5 active:opacity-70"
    >
      <SymbolView name="checkmark.circle.fill" size={14} tintColor={STATE_COLOR.done} />
      <Text
        className={
          opens
            ? "min-w-0 shrink text-sm text-primary-text"
            : "min-w-0 shrink text-sm text-foreground-muted"
        }
      >
        Proved by {proofName(proof)}
      </Text>
    </Pressable>
  );
}

const NOT_STARTED: ReadonlyArray<WorkRow["state"]> = ["proposed", "accepted", "rejected"];

function Acceptance({ row, repository }: { readonly row: WorkRow; readonly repository: string }) {
  const lines = row.detail?.acceptance ?? [];
  const proofs = lines.map((_, index) => row.record.proof?.[index + 1]);
  const proved = proofs.filter(Boolean).length;
  // Before anybody built it, that no line is proved says nothing. Features and Epics never are built.
  const built = row.kind === "story" || row.kind === "bug";
  const counts = proved > 0 || (built && !NOT_STARTED.includes(row.state));
  return (
    <Lines
      label={counts ? `Acceptance · ${proved} of ${lines.length} proved` : "Acceptance"}
      lines={lines}
      own={row.number}
      proofs={counts ? proofs : undefined}
      repository={repository}
    />
  );
}

function NewestNote({ note, own }: { readonly note: WorkEvent; readonly own: number }) {
  const [whole, setWhole] = useState(false);
  const words = note.words ?? "";
  const short = shortNote(words);
  return (
    <Section label="Newest note">
      <Text className="text-xs text-foreground-muted">
        {note.by} · {ago(note.hoursAgo)}
      </Text>
      <WorkText text={whole ? words : short} own={own} />
      {short === words ? null : (
        <Pressable accessibilityRole="button" hitSlop={8} onPress={() => setWhole(!whole)}>
          <Text className="text-sm font-t3-medium text-primary-text">
            {whole ? "Show less" : "Show all of it"}
          </Text>
        </Pressable>
      )}
    </Section>
  );
}

function Under({
  row,
  rows,
  slug,
}: {
  readonly row: WorkRow;
  readonly rows: ReadonlyArray<WorkRow>;
  readonly slug: string;
}) {
  const navigation = useNavigation();
  const { done, total } = countUnder(rows);
  return (
    <View className="pt-5">
      <Text className="px-5 pb-1 text-xs font-t3-medium text-foreground-muted">
        {row.kind === "epic" ? "Features" : "Stories and Bugs"}
        {total > 0 ? ` · ${done} of ${total} done` : ""}
      </Text>
      {rows.map((entry) => (
        <WorkRowView
          key={entry.number}
          row={entry}
          onPress={() =>
            navigation.dispatch(StackActions.push("WorkItem", { slug, number: entry.number }))
          }
        />
      ))}
    </View>
  );
}

/** What it is for and what is wrong now. */
function Why({ row }: { readonly row: WorkRow }) {
  return (
    <>
      {row.detail?.purpose ? (
        <Section label="Purpose">
          <WorkText text={row.detail.purpose} own={row.number} />
        </Section>
      ) : null}
      {row.detail?.problem ? (
        <Section label="Problem">
          <WorkText text={row.detail.problem} own={row.number} />
        </Section>
      ) : null}
    </>
  );
}

/** Everything that happened to it, newest first, in the web's words. */
function History({ row }: { readonly row: WorkRow }) {
  const events = row.record.events ?? [];
  if (events.length === 0) return null;
  return (
    <Section label="History">
      {events.map((event, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- two events can read alike; counted from the oldest, so a new one on top leaves the others as they are
        <View key={events.length - index} className="gap-0.5 pb-3">
          <Text className="text-xs text-foreground-muted">
            <Text className="text-xs font-t3-medium text-foreground">{workEventTitle(event)}</Text>{" "}
            · {event.by} · {ago(event.hoursAgo)}
          </Text>
          {event.words ? <WorkText text={workEventWords(event) ?? ""} own={row.number} /> : null}
        </View>
      ))}
    </Section>
  );
}

/** Everything the item says about itself. */
function Spec({ row, reading }: { readonly row: WorkRow; readonly reading: boolean }) {
  const { detail, record } = row;
  const requirements = detail?.requirements ?? [];
  const isLater = (_: string, index: number) => record.requirementLinks?.[index + 1]?.later;
  const now = requirements.filter((line, index) => !isLater(line, index));
  const included = record.included ?? [];
  const notIncluded = [
    ...(record.notIncluded ?? []),
    ...requirements.filter(isLater).map((line) => `Left for later: ${line}`),
  ];
  const says = [detail?.purpose, detail?.problem, record.affects, record.approach].some(Boolean);
  if (!says && [requirements, included, notIncluded].every((lines) => lines.length === 0))
    return reading ? null : <Empty>Nothing is written about it yet.</Empty>;
  return (
    <>
      <Why row={row} />
      {record.affects ? (
        <Section label="Who it matters to">
          <WorkText text={record.affects} own={row.number} />
        </Section>
      ) : null}
      <Lines label="Requirements" lines={now} own={row.number} />
      {record.approach ? (
        <Section label={row.kind === "bug" ? "How it is fixed" : "How it is built"}>
          <WorkText text={record.approach} own={row.number} />
        </Section>
      ) : null}
      <Lines label="Included" lines={included} own={row.number} />
      <Lines label="Not included" lines={notIncluded} own={row.number} />
    </>
  );
}

const TABS = [
  { value: "overview", label: "Overview" },
  { value: "spec", label: "Spec" },
  { value: "activity", label: "Activity" },
] as const;

/** All of an item below its title and facts. While it is still `reading`, nothing says it is empty. */
export function WorkItemTabs({
  row,
  project,
  reading,
}: {
  readonly row: WorkRow;
  readonly project: ProjectEntry;
  readonly reading: boolean;
}) {
  const mayChange = useMayChangeWork();
  const [tab, setTab] = useState<(typeof TABS)[number]["value"]>("overview");
  const [draft, setDraft] = useState<NoteDraft>({ text: "", sending: false });
  const { detail } = row;
  const under = rowsUnder(row, project.items);
  const note = newestNote(row);
  const saysWhy = Boolean(detail?.purpose || detail?.problem);
  const needsWhy = !detail?.acceptance.length && under.length === 0;
  return (
    <>
      <View className="px-5 pt-5">
        <SegmentedControl
          size="compact"
          role="tab"
          selected={tab}
          onSelect={setTab}
          options={TABS}
        />
      </View>
      {tab === "overview" ? (
        <>
          {note ? <NewestNote key={note.words} note={note} own={row.number} /> : null}
          <Acceptance row={row} repository={project.repository} />
          {needsWhy ? <Why row={row} /> : null}
          {under.length > 0 ? <Under row={row} rows={under} slug={project.slug} /> : null}
          {needsWhy && !saysWhy && !note && !reading ? (
            <Empty>It doesn't say yet what it is for.</Empty>
          ) : null}
        </>
      ) : tab === "spec" ? (
        <Spec row={row} reading={reading} />
      ) : (
        <>
          {mayChange && row.item ? (
            <NoteSection row={row} draft={draft} setDraft={setDraft} />
          ) : null}
          <History row={row} />
        </>
      )}
    </>
  );
}
