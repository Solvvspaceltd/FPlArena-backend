/**
 * What promotion WOULD do, right now, on live data. Writes nothing.
 *
 * Runs the same queries and the same ordering as runPromotionRelegation, then
 * re-splits exactly as buildDivisionsFromOrder would, and prints who moves.
 *
 *   npx ts-node scripts/check-promotion-dryrun.ts
 */
import { prisma } from "../src/utils/prisma";
import { reorderForPromotion, movePlacesFor } from "../src/services/divisionRules";
import { divisionCountFor } from "../src/services/divisions";

async function main() {
  const leagues = await prisma.league.findMany({
    where: { status: "ACTIVE" },
    select: { id: true, name: true },
    orderBy: { createdAt: "asc" },
  });

  for (const l of leagues) {
    const divs = await prisma.division.findMany({
      where: { leagueId: l.id },
      orderBy: [{ cycle: "desc" }, { tier: "asc" }],
    });
    if (!divs.length) continue;
    const cycle = divs[0].cycle;
    const current = divs.filter((d) => d.cycle === cycle);
    if (current.length < 2) continue; // nothing to promote between

    const standings = await Promise.all(
      current.map((d) =>
        prisma.entry.findMany({
          where: { divisionId: d.id },
          orderBy: [{ leaguePoints: "desc" }, { totalPoints: "desc" }],
          select: {
            id: true, leaguePoints: true, totalPoints: true,
            user: { select: { displayName: true, fplTeamName: true } },
          },
        })
      )
    );

    const nameOf = new Map<string, string>();
    standings.flat().forEach((e: any) =>
      nameOf.set(e.id, e.user?.fplTeamName || e.user?.displayName || e.id.slice(0, 6))
    );

    const outstanding = await prisma.fixture.count({
      where: { divisionId: { in: current.map((d) => d.id) }, settled: false },
    });

    console.log("\n" + "=".repeat(64));
    console.log(`${l.name} - cycle ${cycle}`);
    console.log(outstanding
      ? `  ${outstanding} fixture(s) still unsettled, so promotion will not run yet.`
      : `  cycle complete - promotion will run at the next 07:00 sweep.`);
    console.log(`  (this is what it WOULD do with the table as it stands)\n`);

    current.forEach((d, i) => {
      const n = standings[i].length;
      console.log(`  ${d.name}: ${n} managers, ${movePlacesFor(n)} up / ${movePlacesFor(n)} down`);
    });

    const before = new Map<string, string>();
    current.forEach((d, i) => standings[i].forEach((e: any) => before.set(e.id, d.name)));

    const order = reorderForPromotion(standings.map((t) => t.map((e: any) => e.id)));
    const count = divisionCountFor(order.length);
    const per = Math.ceil(order.length / count);

    const after = new Map<string, string>();
    for (let tier = 1; tier <= count; tier++) {
      const slice = order.slice((tier - 1) * per, tier * per);
      const name = current[tier - 1] ? current[tier - 1].name : `Tier ${tier}`;
      slice.forEach((id) => after.set(id, name));
    }

    let moved = 0;
    console.log("");
    for (const [id, was] of before) {
      const now = after.get(id);
      if (now && now !== was) {
        moved++;
        const dir = current.findIndex((d) => d.name === now) < current.findIndex((d) => d.name === was)
          ? "UP  " : "DOWN";
        console.log(`    ${dir}  ${nameOf.get(id)}  ${was} -> ${now}`);
      }
    }
    console.log(`\n  ${moved} manager(s) would change division.`);
    if (!moved) console.log(`  >>> nobody moves. That is the bug that was fixed - shout if you see this.`);
  }

  console.log("\n" + "=".repeat(64));
  await prisma.$disconnect();
}

main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
