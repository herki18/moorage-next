/**
 * The shapes the Work, Milestone and Goal pages draw, and the small helpers they share. The server's
 * own items are turned into these by moorageWork.ts; a dev version's made-up ones are in
 * moorageSampleWork.ts, which no app may load at its start.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  MoorageCheckoutRef,
  MoorageDefaultCheckout,
} from "@t3tools/contracts/moorageProducts";
import type { MoorageWorkItem, MoorageWorkThreadTie } from "@t3tools/contracts/moorageWork";

export interface SamplePicture {
  readonly alt: string;
  readonly src: string;
}

export type Proof =
  | { readonly kind: "commit"; readonly id: string }
  | { readonly kind: "pull-request"; readonly number: number }
  | { readonly kind: "picture"; readonly picture: SamplePicture }
  /** Named as a person would say what it tries. */
  | { readonly kind: "test"; readonly name: string };

/** One step of a Story or Bug. Beyond its title and state, it says only what somebody wrote down. */
export interface WorkTask {
  readonly title: string;
  readonly state: "to-do" | "in-progress" | "done";
  readonly what?: string;
  readonly who?: string;
  readonly finishedHoursAgo?: number;
  /** The acceptance line it proves. */
  readonly proves?: number;
  readonly note?: string;
}

export interface RequirementLinks {
  /** The acceptance lines that check it. */
  readonly checkedBy?: ReadonlyArray<number>;
  /** On a Feature: the Story that covers it. */
  readonly coveredBy?: number;
  readonly later?: boolean;
}

/** One answer to a hard case that the requirements and acceptance lines leave open. */
export interface SpecLine {
  readonly text: string;
  /** A person agrees to this line by accepting the item. At most three are. */
  readonly agreed?: boolean;
  readonly proof?: Proof;
}

export interface WorkEvent {
  readonly kind:
    | "filed"
    | "accepted"
    | "started"
    | "stopped"
    | "sent-back"
    | "pull-request"
    | "note"
    | "spec"
    | "merged"
    | "on-dev"
    | "released"
    | "done"
    | "rejected";
  readonly hoursAgo: number;
  readonly by: string;
  /** The owner's words when accepting or rejecting, or what a note says. */
  readonly words?: string;
  /** An accept the owner made with Work on it. */
  readonly byWorkOnIt?: true;
  readonly thread?: string;
  readonly pullRequest?: number;
  /** The merged commit, shortened, where no pull request carried it. */
  readonly commit?: string;
  /** A changed spec line; the event's words say why. */
  readonly specLine?: { readonly number: number; readonly was: string; readonly now: string };
}

export interface WorkRecord {
  readonly ask?: { readonly by: string; readonly words: string };
  readonly affects?: string;
  /** What a Bug looks like when it happens. */
  readonly picture?: SamplePicture;
  readonly proof?: Readonly<Record<number, Proof>>;
  /** At most eight lines. Most items need none. */
  readonly spec?: ReadonlyArray<SpecLine>;
  /** Why a Proposed item will need a spec it doesn't have yet. */
  readonly needsSpec?: string;
  readonly tasks?: ReadonlyArray<WorkTask>;
  readonly requirementLinks?: Readonly<Record<number, RequirementLinks>>;
  readonly included?: ReadonlyArray<string>;
  readonly notIncluded?: ReadonlyArray<string>;
  readonly approach?: string;
  /** The Feature it is under, by number in the same Project. */
  readonly feature?: number;
  /** The Epic a Feature is under. */
  readonly epic?: number;
  /** The finished Feature a Bug was found in. */
  readonly foundIn?: number;
  /** A Goal of the Product, by its key. */
  readonly goal?: string;
  /** Other items as `project:number`. */
  readonly related?: ReadonlyArray<string>;
  readonly findings?: ReadonlyArray<string>;
  /** A made-up item's threads, by title: the examples tie it to their threads of that name. */
  readonly threads?: ReadonlyArray<{
    readonly title: string;
    readonly agent: string;
    readonly state: "working" | "waiting" | "finished";
  }>;
  readonly pullRequests?: ReadonlyArray<{
    readonly number: number;
    readonly title: string;
    readonly state: "open" | "merged";
    /** Unknown until the server watches the pull request. */
    readonly checks?: "passing" | "failing" | "pending";
    readonly url?: string;
  }>;
  readonly events?: ReadonlyArray<WorkEvent>;
}

export interface GoalReading {
  readonly hoursAgo: number;
  readonly value: number;
}

export interface GoalCheck {
  readonly hoursAgo: number;
  readonly by: string;
  readonly good: boolean;
  readonly words?: string;
}

export type GoalMeasure =
  | {
      readonly kind: "number";
      readonly target: number;
      /** Which side of the target is good. */
      readonly good: "under" | "over";
      /** As it follows a number, with its space: " s", "%". */
      readonly unit: string;
      /** Where the number comes from, after "Measured 5 hours ago". */
      readonly source: string;
      /** Oldest first, never empty. */
      readonly readings: ReadonlyArray<GoalReading>;
    }
  /** No number can say it, so a person checks it. Newest first, never empty. */
  | { readonly kind: "by-hand"; readonly checks: ReadonlyArray<GoalCheck> }
  | { readonly kind: "missing"; readonly needs: string };

export interface GoalEvent {
  readonly kind: "set" | "target" | "note" | "retired" | "brought-back";
  readonly hoursAgo: number;
  readonly by: string;
  readonly words?: string;
  readonly thread?: string;
  readonly target?: { readonly was: string; readonly now: string };
}

/**
 * A Goal says what should always be true of a Product, so it has no end: how it is going is worked
 * out from its target and what was measured.
 */
export interface Goal {
  /** Its number, which no other Goal, Milestone or item has. The address and its items name it. */
  readonly key: string;
  readonly name: string;
  readonly why: string;
  readonly measure: GoalMeasure;
  readonly retired?: boolean;
  readonly events: ReadonlyArray<GoalEvent>;
}

export interface SampleDetail {
  readonly purpose: string;
  readonly problem: string;
  readonly requirements: ReadonlyArray<string>;
  readonly acceptance: ReadonlyArray<string>;
}

export interface WorkRow {
  readonly number: number;
  readonly kind: "epic" | "feature" | "story" | "bug";
  readonly title: string;
  readonly state:
    | "proposed"
    | "accepted"
    | "in_progress"
    | "landed"
    | "on_dev"
    | "released"
    | "done"
    | "rejected";
  readonly stateLabel: string;
  readonly area: string;
  /** p0 is the most urgent. */
  readonly priority: "p0" | "p1" | "p2" | "p3";
  /** Null until somebody sizes it. */
  readonly size: "s" | "m" | "l" | "xl" | null;
  readonly hoursAgo: number;
  /** Null until the item is read whole, or while nothing is written. */
  readonly detail: SampleDetail | null;
  readonly record: WorkRecord;
  /** The server's; send it back with a change. */
  readonly revision?: number;
  /** Counts every change to it on the server. */
  readonly touched?: number;
  /** The whole item as the server keeps it, once it was read. */
  readonly item?: MoorageWorkItem;
  /** The threads it is tied to, oldest first. */
  readonly threads?: ReadonlyArray<MoorageWorkThreadTie>;
}

export interface Milestone {
  /** Its number, which no other Goal, Milestone or item has. */
  readonly key: string;
  readonly title: string;
  readonly outcome: string;
  readonly numbers: ReadonlyArray<number>;
  readonly status?: "planned" | "active" | "closed";
  readonly version?: number;
}

export interface ProjectEntry {
  readonly slug: string;
  readonly name: string;
  readonly monogram: string;
  readonly product: string;
  readonly repository: string;
  readonly branch: string;
  readonly setup: string;
  readonly checks: string;
  readonly items: ReadonlyArray<WorkRow>;
  readonly milestones: ReadonlyArray<Milestone>;
  /** The checkout each computer starts new threads in. */
  readonly defaultCheckouts?: ReadonlyArray<MoorageDefaultCheckout>;
  /** Checkouts taken off the Project, which stay on disk with their threads. */
  readonly forgottenCheckouts?: ReadonlyArray<MoorageCheckoutRef>;
  /** Computers where the person chose no default, so a found checkout does not become it. */
  readonly noDefaultOn?: ReadonlyArray<EnvironmentId>;
  /** The server's; send it back with a change. */
  readonly revision: number;
}

export interface ProductEntry {
  /** Stays the same when the Product is renamed. */
  readonly slug: string;
  readonly name: string;
  readonly areas: ReadonlyArray<string>;
  readonly projects: ReadonlyArray<ProjectEntry>;
  readonly goals: ReadonlyArray<Goal>;
  readonly revision: number;
}

const OPEN_STATES: ReadonlySet<WorkRow["state"]> = new Set(["proposed", "accepted", "in_progress"]);

/** Not built yet. What is merged or released is past this, and still open until a person marks it Done. */
export const isOpenWork = (row: WorkRow) => OPEN_STATES.has(row.state);

/** The Stories and Bugs under a Feature, or the Features under an Epic. */
export const rowsUnder = (
  parent: Pick<WorkRow, "kind" | "number">,
  items: ReadonlyArray<WorkRow>,
): ReadonlyArray<WorkRow> =>
  items.filter(
    (row) => (parent.kind === "epic" ? row.record.epic : row.record.feature) === parent.number,
  );

/** Counted as a Milestone counts: only Done is done, and rejected items are left out. */
export function countUnder(rows: ReadonlyArray<WorkRow>) {
  const left = rows.filter((row) => row.state !== "rejected");
  return { done: left.filter((row) => row.state === "done").length, total: left.length };
}

/** A note the server writes by itself when an item's words change. It says nothing about the work. */
const AUTOMATIC_NOTE = /^Changed the [a-z ]+(?:, the [a-z ]+)*(?: and the [a-z ]+)?\.$/;

/** What somebody last noted on an item, which says more about where it stands than its state does. */
export const newestNote = ({ record }: Pick<WorkRow, "record">): WorkEvent | undefined =>
  record.events?.find(
    ({ kind, words }) => kind === "note" && !!words?.trim() && !AUTOMATIC_NOTE.test(words),
  );

const NOTE_LINES = 6;
const NOTE_LENGTH = 280;

/** The start of a long note, ended at a word. One that is only a little longer stays whole. */
export function shortNote(text: string) {
  const lines = text.trim().split("\n");
  const cut = lines.length > NOTE_LINES + 2;
  const start = (cut ? lines.slice(0, NOTE_LINES) : lines).join("\n");
  if (start.length > NOTE_LENGTH * 1.3)
    return `${start.slice(0, NOTE_LENGTH).replace(/\s+\S*$/, "")}…`;
  return cut ? `${start.trimEnd()}…` : text;
}

const EVENT_TITLE: Readonly<Record<WorkEvent["kind"], string>> = {
  filed: "Filed",
  accepted: "Accepted",
  started: "Started",
  stopped: "Back to Ready",
  "sent-back": "Back to In progress",
  "pull-request": "Opened pull request",
  note: "Note",
  spec: "Changed a rule",
  merged: "Merged",
  "on-dev": "Put on dev",
  released: "Released",
  done: "Confirmed and marked done",
  rejected: "Rejected",
};

/** What happened, as the history of an item names it. */
export function workEventTitle(event: WorkEvent) {
  const title = EVENT_TITLE[event.kind];
  // oxlint-disable-next-line t3code/no-untranslated-copy -- prototype copy, English only
  if (event.byWorkOnIt) return `${title} by Work on it`;
  if (event.kind === "pull-request") return `${title} ${event.pullRequest}`;
  if (event.kind !== "merged") return title;
  if (event.pullRequest) return `${title} pull request ${event.pullRequest}`;
  return event.commit ? `${title} as commit ${event.commit}` : title;
}

/** What was said with it. A decision keeps the words it was made with, so those are quoted. */
export const workEventWords = ({ kind, words }: WorkEvent) =>
  words && (kind === "accepted" || kind === "rejected" || kind === "done") ? `“${words}”` : words;

/** A row with the Project its number is looked up in, as every Work list keeps it. */
type ListedRow = WorkRow & { readonly project: ProjectEntry };

const featuresOf = new WeakMap<ReadonlyArray<WorkRow>, ReadonlyMap<number, WorkRow>>();

/** The Feature a Story or Bug is under. The lookup is made once per list, for lists of thousands. */
export function featureOf(row: ListedRow): ListedRow | undefined {
  if (row.record.feature === undefined) return undefined;
  const { items } = row.project;
  let features = featuresOf.get(items);
  if (features === undefined) {
    features = new Map(
      items.flatMap((item) => (item.kind === "feature" ? [[item.number, item] as const] : [])),
    );
    featuresOf.set(items, features);
  }
  const feature = features.get(row.record.feature);
  return feature && { ...feature, project: row.project };
}

export interface FeatureGroup {
  /** The Feature, or an Epic, that heads the group. Null over the items without a Feature. */
  readonly head: ListedRow | null;
  readonly rows: ReadonlyArray<ListedRow>;
}

/**
 * A list's rows under their Features, each row once. A group stands where its first row stood, so
 * the list's order carries over, and the items without a Feature come last. A Feature heads its group
 * also when the list's filter left it out; an Epic heads one of its own, without rows.
 */
export function groupByFeature(rows: ReadonlyArray<ListedRow>): ReadonlyArray<FeatureGroup> {
  const groups = new Map<string, { head: ListedRow; rows: Array<ListedRow> }>();
  const loose: Array<ListedRow> = [];
  for (const row of rows) {
    const planning = row.kind === "epic" || row.kind === "feature";
    const head = planning ? row : featureOf(row);
    if (head === undefined) {
      loose.push(row);
      continue;
    }
    const key = `${head.project.slug}:${head.number}`;
    let group = groups.get(key);
    if (group === undefined) groups.set(key, (group = { head, rows: [] }));
    if (!planning) group.rows.push(row);
  }
  return loose.length === 0
    ? [...groups.values()]
    : [...groups.values(), { head: null, rows: loose }];
}

/** The scope over every Project. */
export const ALL_SCOPE = "all";

/** A whole Product as a scope, where a Project's slug also goes: no repository name starts with `~`. */
export const productScope = (product: Pick<ProductEntry, "slug">) => `~${product.slug}`;

/** What the breadcrumb (or the phone's title) shows: everything, a Product, or one Project of it. */
export interface WorkScope {
  readonly slug: string;
  /** Null under All. */
  readonly product: ProductEntry | null;
  /** Null under All and for a whole Product. */
  readonly project: ProjectEntry | null;
  readonly projects: ReadonlyArray<ProjectEntry>;
}

/** Undefined for a Project or Product that is gone, and for a Product with no Projects to show. */
export function findWorkScope(
  products: ReadonlyArray<ProductEntry>,
  slug: string,
): WorkScope | undefined {
  if (slug === ALL_SCOPE)
    return {
      slug,
      product: null,
      project: null,
      projects: products.flatMap((product) => product.projects),
    };
  for (const product of products) {
    if (slug === productScope(product))
      return product.projects.length === 0
        ? undefined
        : { slug, product, project: null, projects: product.projects };
    const project = product.projects.find((entry) => entry.slug === slug);
    if (project) return { slug, product, project, projects: [project] };
  }
  return undefined;
}
