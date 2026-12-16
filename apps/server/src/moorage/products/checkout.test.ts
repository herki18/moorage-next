import { assert, it } from "@effect/vitest";

import { cloneFailureOf, sameRepository } from "./checkout.ts";

it("gives git's clone failures a plain reason", () => {
  const cases = [
    [
      "remote: Repository not found. fatal: repository 'https://github.com/o/n/' not found",
      "no-access",
    ],
    [
      "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
      "no-access",
    ],
    [
      "git@github.com: Permission denied (publickey). fatal: Could not read from remote repository. Please make sure you have the correct access rights and the repository exists.",
      "no-access",
    ],
    [
      "fatal: unable to access 'https://github.com/o/n/': The requested URL returned error: 403",
      "no-access",
    ],
    [
      "fatal: unable to access 'https://github.com/o/n/': Could not resolve host: github.com",
      "unreachable",
    ],
    [
      "ssh: Could not resolve hostname github.com: Name or service not known fatal: Could not read from remote repository. Please make sure you have the correct access rights",
      "unreachable",
    ],
    [
      "fatal: unable to access 'https://git.example.com/o/n/': Failed to connect to git.example.com port 443 after 3 ms: Couldn't connect to server",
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
    ["Destination path already exists and is not empty.", "destination-taken"],
    ["fatal: Remote branch release not found in upstream origin", undefined],
  ] as const;
  for (const [detail, reason] of cases) assert.strictEqual(cloneFailureOf(detail), reason, detail);
});

it("matches one repository however its address is written", () => {
  assert.isTrue(sameRepository("git@github.com:Owner/Name.git", "https://github.com/owner/name"));
  assert.isFalse(sameRepository("https://github.com/owner/name", "https://github.com/owner/other"));
  assert.isFalse(sameRepository("", "https://github.com/owner/name"));
});
