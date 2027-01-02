import { assert, it } from "@effect/vitest";
import type { MoorageBackupStatus } from "@t3tools/contracts/moorageBackups";

import { backupPlaces, backupWarning } from "./moorageBackups.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 100 * DAY;
const made = (daysAgo: number) => ({ takenAt: NOW - daysAgo * DAY, folder: `/backups/${daysAgo}` });
const good: MoorageBackupStatus = {
  newest: made(0.5),
  kept: 14,
  problem: null,
  elsewhere: { label: "Laptop", newest: made(0.5), problem: null },
};

it("warns when backups fail or stop, and not for a computer that is off for a weekend", () => {
  const elsewhere = (
    newest: ReturnType<typeof made> | null,
    problem: NonNullable<MoorageBackupStatus["elsewhere"]>["problem"],
  ): MoorageBackupStatus => ({ ...good, elsewhere: { label: "Laptop", newest, problem } });
  for (const [status, warns] of [
    [null, false],
    [good, false],
    [{ ...good, newest: null, kept: 0, elsewhere: null }, false],
    [{ ...good, elsewhere: null }, false],
    [{ ...good, problem: "disk-full" }, true],
    [{ ...good, newest: made(2.1) }, true],
    [elsewhere(made(1.5), null), false],
    [elsewhere(made(2.5), "unreachable"), false],
    [elsewhere(made(3.5), "unreachable"), true],
    [elsewhere(null, "unreachable"), true],
    [elsewhere(made(1.5), "link-ended"), true],
  ] as const)
    assert.strictEqual(backupWarning(status, NOW) !== null, warns, JSON.stringify(status));
});

it("says plainly when the only backup is on the same disk", () => {
  const [here, other] = backupPlaces({ ...good, elsewhere: null }, "Studio", NOW);
  assert.include(here?.text, "14 backups are kept.");
  assert.include(other?.text, "a broken disk in Studio would lose everything");
});
