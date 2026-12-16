import { assert, it } from "@effect/vitest";

import { cloneFailureOf, fallbackReason, sameRepository } from "./checkout.ts";

it("gives git's clone failures a plain reason", () => {
  const cases = [
    [
      "remote: Repository not found. fatal: repository 'https://github.com/o/n/' not found",
      "no-access",
    ],
    [
      "git@github.com: Permission denied (publickey). fatal: Could not read from remote repository. Please make sure you have the correct access rights and the repository exists.",
      "no-access",
    ],
    [
      "ssh: Could not resolve hostname github.com: Name or service not known fatal: Could not read from remote repository. Please make sure you have the correct access rights",
      "unreachable",
    ],
    [
      "error: unable to write file src/a.ts: No space left on device fatal: unable to checkout working tree",
      "no-space",
    ],
    [
      "fatal: destination path 'n' already exists and is not an empty directory.",
      "destination-taken",
    ],
    ["fatal: Remote branch release not found in upstream origin", undefined],
  ] as const;
  for (const [detail, reason] of cases) assert.strictEqual(cloneFailureOf(detail), reason, detail);
});

it("keeps an https refusal when the SSH try after it fails too", () => {
  assert.strictEqual(fallbackReason("no-access", "unreachable"), "no-access");
  assert.strictEqual(fallbackReason("unreachable", undefined), "unreachable");
});

it("matches one repository however its address is written", () => {
  assert.isTrue(sameRepository("git@github.com:Owner/Name.git", "https://github.com/owner/name"));
  assert.isTrue(sameRepository("github.com/owner/name", "https://github.com/owner/name.git"));
  assert.isFalse(sameRepository("https://github.com/owner/name", "https://github.com/owner/other"));
  assert.isFalse(sameRepository("", "https://github.com/owner/name"));
});
