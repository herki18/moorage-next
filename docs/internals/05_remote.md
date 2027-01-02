# Remote environments

Verify environment identity before sending credentials. Routes and repository matches are hints.
Never downgrade HTTPS or fall back to loopback. Changing the route set revokes PR routing trust.
Reordering preserves it. Keep [identity repair state](../../apps/server/src/environment/ServerEnvironment.ts)
across competing initializers.

## Peer links

- [Peer calls](../../apps/server/src/peer/PeerLinks.ts) intersect `T3-Mode-Limit` with the target's grant.
  Namespace retry keys by caller because callers share one target session.
- An "any account" id (Moorage Next) goes over the link as written. The target picks, since only it
  knows its accounts and their limits, and never says what they have left except in a refusal.
- Below Full access, preserve [linkOrigin](../../apps/server/src/mcp/linkOrigin.ts) through forks,
  children and spawns. Only same-origin threads may be changed. No project, settings, schedule
  or link changes. Skip setup and layout commands. Refuse launches requiring a layout.
  Even Full access needs [layout approval](04_environment-auth.md#non-standard-principals).
- A captain's takeover of a linked thread never moves the thread. It is two records, one on each
  machine, joined by a `claimId`. [One attempt](../../apps/server/src/peer/CaptainClaims.ts): a
  failed takeover is undone once and reported, with no retries or recovery. The thread's user can
  always release it with the captain's machine off or unlinked.
- Keep thread relay read-only. Only Full access can mint client pairing on the target.
  Enforce it there. Keep pairing human-triggered and check every delegated scope for new links.
- Copies (Moorage Next) need Full access. The server that keeps Products posts what its threads
  are told to each server it links to ([`copyHttp.ts`](../../apps/server/src/moorage/copies/copyHttp.ts)).
  Every thread there follows it, full-access ones included, so a narrower link would steer more than
  it holds. A copy ends with the session that brought it, and only a session that is known to have
  ended counts: a failed read is an error, never "no copy".

## Route traps

- Hosted pairing keeps the secret in the fragment and strips it from history.
- Chromium ignores PAC for loopback. Remote previews need fixed SOCKS5, renderer-issued media
  tickets per connection and no direct fallback. Tunnel loopback only, never link-local.
  Both listeners must verify the local OS user on Linux and macOS. Windows lacks that check.
- [SSH cleanup](../../packages/ssh/src/tunnel.ts) stops only servers it launched.
  Negotiate capabilities across versions. See [updates](07_server-updates.md).
