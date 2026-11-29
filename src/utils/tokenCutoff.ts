/**
 * When a token is too old to be trusted.
 *
 * Its own module, with no imports, for two reasons. It is on the path every
 * authenticated request takes, so it is tested directly
 * (scripts/check-token-cutoff.ts) rather than through a request; and keeping it
 * free of the Prisma client means that test runs anywhere, including a machine
 * with no database and no query engine.
 */

/** One second, in milliseconds. See the note below. */
const IAT_SLACK_MS = 1000;

/**
 * Whether a token minted at `iat` predates the last password change.
 *
 * Pulled out of the middleware so it can be tested without a database or a
 * request. scripts/check-token-cutoff.ts exercises it.
 *
 * Every branch here fails open, which is deliberate and matches the rest of the
 * standing check: no recorded change, or an iat the token did not carry, means
 * there is nothing to compare and the request proceeds. The worst acceptable
 * failure is a stale token living slightly too long. Locking out the whole user
 * base because a claim was missing is not acceptable.
 *
 * The slack is because iat is whole seconds, floored. A token minted at
 * 10:00:00.800 carries iat 10:00:00, so against a change recorded at
 * 10:00:00.200 the raw comparison would retire a token that was in fact issued
 * after it. One second covers that; it is no use to an attacker.
 */
export function tokenRetired(iat: unknown, changedAt: Date | null | undefined): boolean {
  if (!changedAt) return false;
  if (typeof iat !== "number" || !isFinite(iat)) return false;
  const changed = changedAt.getTime();
  if (!isFinite(changed)) return false;
  return iat * 1000 < changed - IAT_SLACK_MS;
}
