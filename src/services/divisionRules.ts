/**
 * The rules of the pyramid, as pure functions.
 *
 * Its own module, with no imports, for the same reason as utils/tokenCutoff:
 * this decides who gets promoted and who goes down, so it is tested directly
 * (scripts/check-divisions.ts) rather than through a database, and that test
 * runs anywhere.
 */

// A division smaller than this does not run at all.
export const MIN_DIVISION_SIZE = 4;

// How many go up and down, as a share of the division rather than a fixed
// number, so one rule covers a ten-manager test league and a 1,250-strong
// Premier League without a code change. The app reads the figure from the API,
// so growing out of one setting never means another App Store review.
//
// A fifth of the division, never more than a third (a tier that turns over
// cannot form rivalries) and never fewer than one. A division of ten moves two,
// which is exactly what this league has always done, so nothing changes at
// today's size; a tier of 1,250 moves 250.
export const MOVE_SHARE = 0.2;

export function movePlacesFor(divisionSize: number): number {
  if (!isFinite(divisionSize) || divisionSize < MIN_DIVISION_SIZE) return 0;
  const share = Math.round(divisionSize * MOVE_SHARE);
  return Math.max(1, Math.min(share, Math.floor(divisionSize / 3)));
}
// Promotion is NOT time based. A cycle ends when every division in the league
// has settled all of its fixtures — see runPromotionRelegation — so each tier
// plays everyone once (or twice, below) and the table is genuinely decided
// before anyone moves. This constant is only a floor for how long a generated
// cycle should last.

/**
 * The league-wide order after a cycle, best to worst, from each tier's
 * standings (best first).
 *
 * A tier's new membership is whoever came down from above, then its own
 * stayers, then whoever came up from below. The order is then re-split into
 * divisions by buildDivisionsFromOrder, so getting this sequence right IS the
 * promotion.
 *
 * This previously pushed each tier's relegated players immediately before the
 * next tier's promoted ones. Re-split into equal divisions, that put both
 * groups back exactly where they started: with tiers of the same size nobody
 * moved at all, in any league, ever. scripts/check-divisions.ts now proves
 * movement happens.
 *
 * Pure, so it can be tested without a database.
 */
export function reorderForPromotion(tiers: string[][]): string[] {
  const up: string[][] = [];
  const stay: string[][] = [];
  const down: string[][] = [];

  tiers.forEach((ids, i) => {
    const places = movePlacesFor(ids.length);
    const goingUp = i === 0 || places === 0 ? [] : ids.slice(0, places);
    const goingDown =
      i === tiers.length - 1 || places === 0 ? [] : ids.slice(ids.length - places);
    const upSet = new Set(goingUp);
    const downSet = new Set(goingDown);
    up.push(goingUp);
    down.push(goingDown);
    stay.push(ids.filter((id) => !upSet.has(id) && !downSet.has(id)));
  });

  const order: string[] = [];
  for (let i = 0; i < tiers.length; i++) {
    if (i > 0) order.push(...down[i - 1]);
    order.push(...stay[i]);
    if (i < tiers.length - 1) order.push(...up[i + 1]);
  }
  return order;
}

// How far behind the current gameweek a fixture must fall before it settles on
// whatever scores exist, counting a missing one as nil.
//
// A fixture used to wait for BOTH managers to have a score, for ever. One
// manager with no score — a failed sync, a team they unlinked, an account that
// went quiet — held that fixture open, and promotion will not run while any
// fixture in a cycle is unsettled. So a single missing score froze the whole
// league's pyramid permanently: no promotion, no new cycle, and no fixtures for
// anybody. Two gameweeks is long enough for the sync to catch up and short
// enough that nobody is left with nothing to play.
export const STALE_AFTER_GAMEWEEKS = 2;

export function shouldSettleWithMissing(
  gameweek: number,
  currentGameweek: number | null | undefined
): boolean {
  if (currentGameweek == null || !isFinite(currentGameweek) || !isFinite(gameweek)) return false;
  return currentGameweek - gameweek >= STALE_AFTER_GAMEWEEKS;
}

/**
 * Give every division in a league the same number of rounds.
 *
 * A cycle ends only when EVERY division has played out its fixtures, so a
 * league whose divisions have different schedule lengths leaves the short ones
 * idle. That is exactly what happened: a Premier of eight played to GW13 while
 * a Championship of five played to GW15, and the eight had nothing to play for
 * two gameweeks while the five caught up. Nothing was broken; the schedule was
 * simply uneven.
 *
 * Short schedules are padded by replaying the round robin, reversed first so
 * nobody plays the same fixture the same way round twice running.
 */
export function equaliseRounds<T>(
  schedules: Array<Array<Array<[T, T | null]>>>,
  minRounds = 0
): Array<Array<Array<[T, T | null]>>> {
  const longest = schedules.reduce((m, s) => Math.max(m, s.length), 0);
  const target = Math.max(longest, minRounds);

  return schedules.map((base) => {
    if (!base.length || base.length >= target) return base;
    const out = base.slice();
    while (out.length < target) {
      const extra = out.length - base.length;
      const src = base[extra % base.length];
      const lap = Math.floor(extra / base.length);
      out.push(
        lap % 2 === 0
          ? (src.map(([h, a]) => [a, h]) as Array<[T, T | null]>)
          : (src.map(([h, a]) => [h, a]) as Array<[T, T | null]>)
      );
    }
    return out;
  });
}
