/**
 * Does the pyramid actually move anybody?
 *
 * It did not. Promotion and relegation ordered each tier as
 * [promoted, stayers, relegated] and concatenated the tiers, which — once that
 * order was re-split into equal divisions — put every manager back in the tier
 * they started in. Zero movement, at 13 testers and at 2,000. The feature on
 * the homepage, in the rules and in the App Store listing did nothing.
 *
 * No database and no network: the rules are pure functions in their own module.
 *
 *   npm run check:divisions
 */
import {
  movePlacesFor,
  reorderForPromotion,
  shouldSettleWithMissing,
  equaliseRounds,
  MIN_DIVISION_SIZE,
  STALE_AFTER_GAMEWEEKS,
} from "../src/services/divisionRules";

let failures = 0;

function check(label: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) console.log(`        got ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
}

/** Split an order back into tiers the way buildDivisionsFromOrder does. */
function resplit(order: string[], count: number): string[][] {
  const per = Math.ceil(order.length / count);
  const out: string[][] = [];
  for (let i = 0; i < count; i++) out.push(order.slice(i * per, (i + 1) * per));
  return out;
}

function tiersOf(sizes: number[]): string[][] {
  return sizes.map((n, t) =>
    Array.from({ length: n }, (_, i) => `t${t + 1}-${String(i + 1).padStart(4, "0")}`)
  );
}

/** How many managers are in a different tier afterwards. */
function movedCount(before: string[][], after: string[][]): number {
  const where = new Map<string, number>();
  before.forEach((t, i) => t.forEach((id) => where.set(id, i)));
  let moved = 0;
  after.forEach((t, i) => t.forEach((id) => { if (where.get(id) !== i) moved++; }));
  return moved;
}

console.log("\n-- how many go up and down, by division size --");
check("below the minimum moves nobody", movePlacesFor(MIN_DIVISION_SIZE - 1), 0);
check("a division of 4 moves 1", movePlacesFor(4), 1);
check("a division of 10 moves 2, exactly as before", movePlacesFor(10), 2);
check("a division of 20 moves 4", movePlacesFor(20), 4);
check("a division of 50 moves 10", movePlacesFor(50), 10);
check("a division of 250 moves 50", movePlacesFor(250), 50);
check("a Premier League of 1,250 moves 250", movePlacesFor(1250), 250);
check("never more than a third of a tiny division", movePlacesFor(5), 1);
check("a nonsense size moves nobody", movePlacesFor(NaN), 0);

console.log("\n-- the bug: managers must actually change tier --");
for (const [label, sizes] of [
  ["two tiers of 10", [10, 10]],
  ["13 testers, 7 and 6", [7, 6]],
  ["three tiers of 10", [10, 10, 10]],
  ["uneven tiers", [12, 9, 7]],
] as Array<[string, number[]]>) {
  const before = tiersOf(sizes);
  const after = resplit(reorderForPromotion(before), sizes.length);
  const moved = movedCount(before, after);
  const ok = moved > 0;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}: ${moved} manager(s) changed tier`);
}

console.log("\n-- and the right ones move --");
{
  const before = tiersOf([10, 10]);
  const after = resplit(reorderForPromotion(before), 2);
  check("the best two of tier 2 are promoted",
    ["t2-0001", "t2-0002"].every((id) => after[0].includes(id)), true);
  check("the worst two of tier 1 are relegated",
    ["t1-0009", "t1-0010"].every((id) => after[1].includes(id)), true);
  check("the top of tier 1 stays put", after[0].includes("t1-0001"), true);
  check("the bottom of tier 2 stays put", after[1].includes("t2-0010"), true);
}

console.log("\n-- nobody is lost, duplicated or invented --");
for (const sizes of [[10, 10], [7, 6], [12, 9, 7], [250, 1250, 500]]) {
  const before = tiersOf(sizes);
  const flatBefore = before.flat().sort();
  const order = reorderForPromotion(before);
  const ok = order.length === flatBefore.length &&
    JSON.stringify([...order].sort()) === JSON.stringify(flatBefore);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${sizes.join(" / ")}: ${order.length} entries, all accounted for`);
}

console.log("\n-- the ends of the pyramid --");
{
  const before = tiersOf([10, 10, 10]);
  const after = resplit(reorderForPromotion(before), 3);
  check("nobody is promoted out of the top tier",
    ["t1-0001", "t1-0002"].every((id) => after[0].includes(id)), true);
  check("nobody is relegated out of the bottom tier",
    ["t3-0009", "t3-0010"].every((id) => after[2].includes(id)), true);
}

console.log("\n-- at the size the platform is being built for --");
{
  const before = tiersOf([250, 1250, 500]);
  const after = resplit(reorderForPromotion(before), 3);
  const moved = movedCount(before, after);
  const ok = moved > 0;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  Elite 250 / Premier 1,250 / Championship 500: ${moved} moved`);
}

console.log("\n-- a missing score must not freeze the league --");
check("a gameweek just gone still waits for the sync",
  shouldSettleWithMissing(15, 15), false);
check("one gameweek behind still waits",
  shouldSettleWithMissing(14, 15), false);
check("two behind settles on what exists",
  shouldSettleWithMissing(13, 15), true);
check("long past settles on what exists",
  shouldSettleWithMissing(2, 16), true);
check("the stuck cycle: GW13 fixtures when the season is at GW16",
  shouldSettleWithMissing(13, 16), true);
check("no current gameweek means wait, never guess",
  shouldSettleWithMissing(13, null), false);
check("an unknown current gameweek means wait",
  shouldSettleWithMissing(13, undefined), false);
check("a nonsense gameweek means wait",
  shouldSettleWithMissing(NaN, 16), false);
check("the grace period is two gameweeks", STALE_AFTER_GAMEWEEKS, 2);

console.log("\n-- every division in a league must finish together --");
{
  // A round robin of n players is n-1 rounds (n even) or n (n odd, with byes).
  function rr(n: number): Array<Array<[string, string | null]>> {
    const rounds = n % 2 === 0 ? n - 1 : n;
    return Array.from({ length: rounds }, () => [["a", "b"]] as Array<[string, string | null]>);
  }

  // The real case: a Premier of eight beside a Championship of five.
  const out = equaliseRounds([rr(8), rr(5)], 4);
  check("eight and five now play the same number of rounds",
    out[0].length === out[1].length, true);
  check("and that number is the longer of the two",
    out[0].length, Math.max(rr(8).length, rr(5).length));

  const three = equaliseRounds([rr(10), rr(6), rr(4)], 4);
  check("three uneven divisions all level up",
    three.every((s) => s.length === three[0].length), true);

  const floor = equaliseRounds([rr(4)], 6);
  check("a cycle is never shorter than the floor", floor[0].length >= 6, true);

  const already = equaliseRounds([rr(8), rr(8)], 4);
  check("equal divisions are left alone", already[0].length, rr(8).length);

  check("an empty league does not throw", equaliseRounds([], 4).length, 0);

  // Padding must replay real fixtures, never produce empty rounds.
  check("padded rounds still contain fixtures",
    out[1].every((r) => r.length > 0), true);
}

if (failures) {
  console.log(`\n${failures} case(s) failed.`);
  process.exit(1);
}
console.log("\nAll cases pass.");
