/**
 * Why has promotion not run?
 *
 * Read-only. Prints the state of every active league's current cycle and names
 * the exact thing blocking it.
 *
 *   npx ts-node scripts/check-cycle.ts
 */
import { prisma } from "../src/utils/prisma";
import { fplService } from "../src/services/fpl";
import { shouldSettleWithMissing, STALE_AFTER_GAMEWEEKS } from "../src/services/divisionRules";

async function main() {
  let current: number | null = null;
  try {
    current = await fplService.getCurrentGameweek();
  } catch (e) {
    console.log("FPL getCurrentGameweek FAILED:", (e as any)?.message);
  }
  console.log(`\ncurrent gameweek from FPL: ${current ?? "UNKNOWN"}`);
  console.log(`stale threshold: ${STALE_AFTER_GAMEWEEKS} gameweeks behind\n`);

  const leagues = await prisma.league.findMany({
    select: { id: true, name: true, status: true },
    orderBy: { createdAt: "asc" },
  });
  console.log(`leagues: ${leagues.length} total, ${leagues.filter(l => l.status === "ACTIVE").length} ACTIVE\n`);

  for (const l of leagues) {
    const divs = await prisma.division.findMany({
      where: { leagueId: l.id },
      orderBy: [{ cycle: "desc" }, { tier: "asc" }],
    });
    if (!divs.length) continue;

    const cycle = divs[0].cycle;
    const current_ = divs.filter((d) => d.cycle === cycle);
    const ids = current_.map((d) => d.id);

    const settled = await prisma.fixture.count({ where: { divisionId: { in: ids }, settled: true } });
    const unsettled = await prisma.fixture.count({ where: { divisionId: { in: ids }, settled: false } });

    console.log("=".repeat(62));
    console.log(`${l.name}   [${l.status}]`);
    console.log(`  cycle ${cycle}, ${current_.length} division(s): ${current_.map(d => d.name + " GW" + d.startGameweek + "-" + d.endGameweek).join(", ")}`);
    console.log(`  fixtures: ${settled} settled, ${unsettled} unsettled`);

    if (l.status !== "ACTIVE") {
      console.log(`  >>> BLOCKED: the promotion sweep only looks at ACTIVE leagues. This one is ${l.status}.`);
      continue;
    }

    if (unsettled === 0) {
      console.log(`  >>> cycle is COMPLETE. runPromotionRelegation should move people at the next 07:00 sweep.`);
      continue;
    }

    const stuck = await prisma.fixture.findMany({
      where: { divisionId: { in: ids }, settled: false },
      orderBy: { gameweek: "asc" },
      take: 200,
    });
    const byGw = new Map<number, number>();
    for (const f of stuck) byGw.set(f.gameweek, (byGw.get(f.gameweek) || 0) + 1);

    console.log(`  unsettled by gameweek:`);
    for (const [gw, n] of Array.from(byGw.entries()).sort((a, b) => a[0] - b[0])) {
      let fin: any = "?";
      try { fin = await fplService.isGwFinished(gw); } catch { fin = "FPL ERROR"; }
      const stale = shouldSettleWithMissing(gw, current);
      console.log(`    GW${gw}: ${n} fixture(s)  dataChecked=${fin}  staleRuleWouldSettle=${stale}`);
      if (fin !== true) {
        console.log(`      >>> BLOCKED: FPL has not set data_checked on GW${gw} yet, so settleFixtures skips it. That flag goes true once bonus points are confirmed, which is normally a day or so after the last match - matches being over is not enough.`);
      }
    }

    // Why is each of the first few stuck?
    console.log(`  first few, and what they are waiting on:`);
    for (const f of stuck.slice(0, 5)) {
      const home = await prisma.gwScore.findFirst({ where: { entryId: f.homeEntryId, gameweek: f.gameweek }, select: { points: true } });
      const away = f.awayEntryId
        ? await prisma.gwScore.findFirst({ where: { entryId: f.awayEntryId, gameweek: f.gameweek }, select: { points: true } })
        : null;
      const missing = [];
      if (!home) missing.push("home score");
      if (f.awayEntryId && !away) missing.push("away score");
      console.log(`    GW${f.gameweek} ${f.id.slice(0, 8)}: ${missing.length ? "missing " + missing.join(" and ") : "has both scores - should have settled"}`);
    }
  }
  console.log("\n" + "=".repeat(62));
  await prisma.$disconnect();
}

main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
