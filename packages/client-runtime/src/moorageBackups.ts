/* oxlint-disable t3code/no-untranslated-copy -- Moorage Next's own copy, English only */
import type {
  MoorageBackupSendProblem,
  MoorageBackupStatus,
} from "@t3tools/contracts/moorageBackups";

const DAY_MS = 24 * 60 * 60 * 1000;
/** One a day, so at two days one is missing. */
const OLD_MS = 2 * DAY_MS;
/** A computer that is off for a weekend is no fault. */
const AWAY_MS = 3 * DAY_MS;

export const BACKUPS_TITLE = "Backups";
export const BACKUPS_NOTE =
  "Work Items, skills, Products and their instructions are saved together once a day, and the last 14 days are kept. Artifacts and chat history are not in them.";

/** One place a backup is, or should be. */
export interface BackupPlace {
  readonly key: "here" | "elsewhere";
  readonly title: string;
  readonly text: string;
  readonly folder: string | null;
  /** Something a person should look at. */
  readonly failing: boolean;
}

const OWN_PROBLEM = {
  damaged: "a database here is damaged",
  "disk-full": "the disk is full",
  failed: "this server's log says why",
} as const;

const elsewhereProblem = (problem: MoorageBackupSendProblem, label: string) => {
  switch (problem) {
    case "unreachable":
      return `It gets the newest once ${label} answers.`;
    case "older":
      return `Update Moorage Next on ${label} so it can take backups.`;
    case "no-full-access":
      return `Link ${label} again with full access so it can take backups.`;
    case "off":
      return `${label} has linked environments turned off, so it takes no backups.`;
    case "link-ended":
      return `The link to ${label} has ended. Link it again so it gets new backups.`;
    case "disk-full":
      return `The disk of ${label} is full, so it took no new backup.`;
    case "failed":
      return `${label} could not take the newest. This server's log says why.`;
  }
};

const at = (epochMs: number) =>
  new Intl.DateTimeFormat(undefined, {
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  }).format(epochMs);

/** Where the backups of a main server are, and what is wrong with them. */
export function backupPlaces(
  { newest, kept, problem, elsewhere }: MoorageBackupStatus,
  server: string,
  now: number,
): ReadonlyArray<BackupPlace> {
  const late = newest !== null && now - newest.takenAt > OLD_MS;
  const wrong =
    problem !== null
      ? `The last try failed: ${OWN_PROBLEM[problem]}.`
      : late
        ? "None was made since."
        : null;
  const here: BackupPlace = {
    key: "here",
    title: server,
    text: [
      newest === null
        ? problem === null
          ? "The first backup is made in a few minutes."
          : "There is no backup yet."
        : `Last backup ${at(newest.takenAt)}. ${kept === 1 ? "1 backup is" : `${kept} backups are`} kept.`,
      wrong,
    ]
      .filter((line) => line !== null)
      .join(" "),
    folder: newest?.folder ?? null,
    failing: wrong !== null,
  };
  if (elsewhere === null)
    return [
      here,
      {
        key: "elsewhere",
        title: "Another computer",
        text: `None has a backup, so a broken disk in ${server} would lose everything. Link a computer with full access and it gets them by itself.`,
        folder: null,
        failing: false,
      },
    ];
  const { label } = elsewhere;
  const has = elsewhere.newest;
  const current = has !== null && has.takenAt === newest?.takenAt;
  const away = elsewhere.problem === "unreachable" && has !== null && now - has.takenAt < AWAY_MS;
  return [
    here,
    {
      key: "elsewhere",
      title: label,
      text: [
        has === null ? "Has no backup yet." : `Has the backup from ${at(has.takenAt)}.`,
        elsewhere.problem === null
          ? current
            ? null
            : "It gets the newest in a few minutes."
          : elsewhereProblem(elsewhere.problem, label),
      ]
        .filter((line) => line !== null)
        .join(" "),
      folder: has?.folder ?? null,
      failing: elsewhere.problem !== null && !away,
    },
  ];
}

/** For a main server's line among the environments; null while its backups are as they should be. */
export const backupWarning = (status: MoorageBackupStatus | null, now: number): string | null =>
  status !== null && backupPlaces(status, "", now).some(({ failing }) => failing)
    ? "Check backups"
    : null;
