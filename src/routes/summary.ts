import { Router } from "express";
import { prisma } from "../utils/prisma";
import { authenticate, AuthRequest } from "../middleware/authenticate";
import { fplService } from "../services/fpl";
import { displayScore } from "../services/scoreFormats";

export const summaryRouter = Router();

/**
 * GET /api/summary
 *
 * One call that powers the Home summary block: the user's headline numbers, a
 * next-fixture line, recent form, and their position in every league they are
 * in. Everything the app needs to answer "how am I doing" without the screen
 * making five separate requests.
 */
summaryRouter.get("/", authenticate, async (req: AuthRequest, res, next) => {
  try {
    const userId = req.userId!;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        displayName: true,
        fplTeamName: true,
        fplTeamId: true,
        totalPoints: true,
        platformRank: true,
        avatarId: true,
      },
    });
    if (!user) return res.status(404).json({ error: "User not found." });

    let currentGameweek: number | null = null;
    let gameweekPoints = 0;
    try {
      currentGameweek = await fplService.getCurrentGameweek();
    } catch (e) {
      /* FPL down must not break the screen */
    }

    // The next deadline, so every client can run a countdown off the boot call.
    // It used to come only from /api/analysis/plan, which meant the web clock
    // read zero for anyone who had not opened Analysis.
    let deadline: string | null = null;
    try {
      const next_ = await fplService.getNextGameweek();
      deadline = next_ ? next_.deadline : null;
    } catch (e) {
      /* same: a missing deadline hides the clock, it does not break the screen */
    }

    // This gameweek's points, from stored scores (live) rather than FPL history.
    if (currentGameweek) {
      const score = await prisma.gwScore.findFirst({
        where: { gameweek: currentGameweek, entry: { userId } },
        orderBy: { syncedAt: "desc" },
        select: { points: true },
      });
      gameweekPoints = score?.points ?? 0;
    }

    // This gameweek's transfer hits, so the app can show "42 - 4 hit" rather
    // than a net number that looks wrong next to the FPL app.
    let hits = 0;
    if (currentGameweek && user.fplTeamId) {
      try {
        const picks = await fplService.getGwPicks(user.fplTeamId, currentGameweek);
        hits = picks?.entry_history?.event_transfers_cost || 0;
      } catch (e) {
        /* optional */
      }
    }

    // Highest score any Clashd player has this gameweek — a target on the Home
    // screen. Deduped isn't needed: max is max even across duplicate rows.
    let gameweekHigh = 0;
    if (currentGameweek) {
      const top = await prisma.gwScore.findFirst({
        where: { gameweek: currentGameweek },
        orderBy: { points: "desc" },
        select: { points: true },
      });
      gameweekHigh = top?.points ?? 0;
    }

    // Did this user post the joint-highest score in the current gameweek?
    // Drives the celebration when they open the app.
    //
    // This must only fire once the gameweek is genuinely FINISHED. Matching the
    // running high after the first match of a weekend is not winning anything,
    // and celebrating it is both wrong and annoying. data_checked is FPL's flag
    // for "all matches played and bonus applied".
    let isGameweekWinner = false;
    if (currentGameweek && gameweekHigh > 0 && gameweekPoints === gameweekHigh) {
      try {
        const finished = await fplService.isGwFinished(currentGameweek);
        isGameweekWinner = finished;
      } catch (e) {
        // If we cannot tell, do not celebrate. A missed balloon is better than
        // a false one.
        isGameweekWinner = false;
      }
    }

    // Position in every league the user is in.
    const entries = await prisma.entry.findMany({
      where: { userId },
      include: {
        league: {
          select: { id: true, name: true, format: true, status: true,
            importedFromFplId: true, importGroupId: true },
        },
        division: { select: { id: true, name: true } },
      },
    });

    const activeEntries = entries.filter((e) => e.league.status !== "COMPLETED");
    const leagueIds = activeEntries.map((e) => e.leagueId);
    const divisionIds = activeEntries
      .map((e) => e.divisionId)
      .filter((d): d is string => !!d);

    // TWO bulk queries instead of four counts per league. Pull every entry in the
    // relevant leagues and divisions once, then rank in memory. This was the main
    // cause of the slow Home load: a user in 10 leagues fired ~40 round-trips.
    const [leagueEntries, divisionEntries] = await Promise.all([
      prisma.entry.findMany({
        where: { leagueId: { in: leagueIds } },
        select: { leagueId: true, totalPoints: true },
      }),
      divisionIds.length
        ? prisma.entry.findMany({
            where: { divisionId: { in: divisionIds } },
            select: { divisionId: true, leaguePoints: true },
          })
        : Promise.resolve([] as { divisionId: string | null; leaguePoints: number }[]),
    ]);

    // Group once.
    const byLeague = new Map<string, number[]>();
    for (const e of leagueEntries) {
      if (!byLeague.has(e.leagueId)) byLeague.set(e.leagueId, []);
      byLeague.get(e.leagueId)!.push(e.totalPoints);
    }
    const byDivision = new Map<string, number[]>();
    for (const e of divisionEntries) {
      if (!e.divisionId) continue;
      if (!byDivision.has(e.divisionId)) byDivision.set(e.divisionId, []);
      byDivision.get(e.divisionId)!.push(e.leaguePoints);
    }

    const leagues = activeEntries.map((e) => {
      const shown = displayScore(e.league.format, e.totalPoints);
      const pts = byLeague.get(e.leagueId) || [];
      const total = pts.length;
      const position = pts.filter((p) => p > e.totalPoints).length + 1;

      let tablePosition: number | null = null;
      let tableTotal: number | null = null;
      if (e.divisionId) {
        const lp = byDivision.get(e.divisionId) || [];
        tableTotal = lp.length;
        tablePosition = lp.filter((p) => p > e.leaguePoints).length + 1;
      }

      return {
        leagueId: e.league.id,
        name: e.league.name,
        format: e.league.format,
        position,
        total,
        tablePosition,
        tableTotal,
        points: shown.value,
        rawPoints: e.totalPoints,
        scoreLabel: shown.label,
        scoreDetail: shown.detail,
        leaguePoints: e.leaguePoints,
        division: e.division?.name || null,
        /* An import creates nine competitions but only the first carries
           importedFromFplId, which is unique by definition. The other eight
           have importGroupId alone, so a flag built on the former was true for
           one league in nine and the Home summary showed seventeen of a
           manager's eighteen as Clashd's own. */
        imported: !!e.league.importGroupId,
        importGroupId: e.league.importGroupId,
        // Movement vs previous rank, for the arrow indicator on Home.
        rankDelta: (e as any).previousRank && (e as any).currentRank
          ? (e as any).previousRank - (e as any).currentRank
          : 0,
      };
    });

    // Best current standing, for the headline line.
    const best = leagues
      .slice()
      .sort((a, b) => a.position / a.total - b.position / b.total)[0];

    // Next fixture across the user's divisions.
    let nextFixture: any = null;
    const myEntryIds = entries.map((e) => e.id);
    if (myEntryIds.length) {
      const fx = await prisma.fixture.findFirst({
        where: {
          settled: false,
          OR: [
            { homeEntryId: { in: myEntryIds } },
            { awayEntryId: { in: myEntryIds } },
          ],
        },
        orderBy: { gameweek: "asc" },
        include: {
          homeEntry: { include: { user: { select: { displayName: true, fplTeamName: true } } } },
          awayEntry: { include: { user: { select: { displayName: true, fplTeamName: true } } } },
          division: { select: { name: true } },
        },
      });
      if (fx) {
        const iAmHome = myEntryIds.includes(fx.homeEntryId);
        const oppEntry = iAmHome ? fx.awayEntry : fx.homeEntry;
        const oppEntryId = iAmHome ? fx.awayEntryId : fx.homeEntryId;

        // Opponent's last five results in the same division.
        let oppForm: string[] = [];
        if (oppEntryId) {
          const oppRecent = await prisma.fixture.findMany({
            where: {
              settled: true,
              OR: [{ homeEntryId: oppEntryId }, { awayEntryId: oppEntryId }],
            },
            orderBy: { gameweek: "desc" },
            take: 5,
          });
          oppForm = oppRecent
            .map((f) => {
              const home = f.homeEntryId === oppEntryId;
              const mine2 = home ? f.homePoints ?? 0 : f.awayPoints ?? 0;
              const theirs2 = home ? f.awayPoints ?? 0 : f.homePoints ?? 0;
              if (f.awayEntryId === null) return "W";
              return mine2 > theirs2 ? "W" : mine2 < theirs2 ? "L" : "D";
            })
            .reverse();
        }

        // Live scores for both sides, so Home can show the head-to-head while
        // matches are on rather than only the teams' names.
        let oppLiveScore: number | null = null;
        if (oppEntryId && fx.gameweek === currentGameweek) {
          const oppScore = await prisma.gwScore.findFirst({
            where: { gameweek: fx.gameweek, entryId: oppEntryId },
            orderBy: { syncedAt: "desc" },
            select: { points: true },
          });
          oppLiveScore = oppScore?.points ?? null;
        }

        nextFixture = {
          gameweek: fx.gameweek,
          division: fx.division?.name || null,
          opponent: oppEntry
            ? oppEntry.user.fplTeamName || oppEntry.user.displayName
            : "Bye",
          opponentForm: oppForm,
          // Only populated when the fixture is THIS gameweek and scores exist.
          live: fx.gameweek === currentGameweek,
          myScore: fx.gameweek === currentGameweek ? gameweekPoints : null,
          opponentScore: oppLiveScore,
        };
      }
    }

    // This week's head-to-head in EVERY league, not just the first one found.
    // nextFixture above answers "who do I play" once for the whole account,
    // which is wrong for anybody in more than one division: Home could only
    // ever show one of their fixtures, so an imported group's match was
    // invisible unless it happened to be the one that query landed on.
    //
    // Two bulk queries, not one per league, for the same reason the standings
    // above are ranked in memory rather than counted per league.
    if (myEntryIds.length) {
      const entryToLeague = new Map<string, string>();
      for (const e of entries) entryToLeague.set(e.id, e.leagueId);

      const open = await prisma.fixture.findMany({
        where: {
          settled: false,
          OR: [
            { homeEntryId: { in: myEntryIds } },
            { awayEntryId: { in: myEntryIds } },
          ],
        },
        orderBy: { gameweek: "asc" },
        include: {
          homeEntry: { include: { user: { select: { displayName: true, fplTeamName: true } } } },
          awayEntry: { include: { user: { select: { displayName: true, fplTeamName: true } } } },
        },
      });

      // Every opponent's live score for this gameweek, in one query.
      const oppIds = Array.from(new Set(
        open
          .filter((f) => f.gameweek === currentGameweek)
          .map((f) => (myEntryIds.includes(f.homeEntryId) ? f.awayEntryId : f.homeEntryId))
          .filter((id): id is string => !!id)
      ));
      const oppScores = new Map<string, number>();
      if (oppIds.length) {
        const rows = await prisma.gwScore.findMany({
          where: { gameweek: currentGameweek, entryId: { in: oppIds } },
          orderBy: { syncedAt: "desc" },
          select: { entryId: true, points: true },
        });
        for (const r of rows) {
          if (!oppScores.has(r.entryId)) oppScores.set(r.entryId, r.points);
        }
      }

      // The earliest open fixture per league. `open` is already ordered by
      // gameweek, so the first one seen for a league is the one to show.
      const byLeagueFixture = new Map<string, any>();
      for (const f of open) {
        const mineIsHome = myEntryIds.includes(f.homeEntryId);
        const myEntryId = mineIsHome ? f.homeEntryId : f.awayEntryId;
        const leagueId = myEntryId ? entryToLeague.get(myEntryId) : null;
        if (!leagueId || byLeagueFixture.has(leagueId)) continue;

        const oppEntry = mineIsHome ? f.awayEntry : f.homeEntry;
        const oppEntryId = mineIsHome ? f.awayEntryId : f.homeEntryId;
        const live = f.gameweek === currentGameweek;

        byLeagueFixture.set(leagueId, {
          gameweek: f.gameweek,
          opponent: oppEntry
            ? oppEntry.user.fplTeamName || oppEntry.user.displayName
            : "Bye",
          live,
          myScore: live ? gameweekPoints : null,
          opponentScore: live && oppEntryId ? oppScores.get(oppEntryId) ?? null : null,
        });
      }

      for (const l of leagues as any[]) {
        l.fixture = byLeagueFixture.get(l.leagueId) || null;
      }
    }

    // Last few settled results, for a form strip.
    let form: string[] = [];
    if (myEntryIds.length) {
      const recent = await prisma.fixture.findMany({
        where: {
          settled: true,
          OR: [
            { homeEntryId: { in: myEntryIds } },
            { awayEntryId: { in: myEntryIds } },
          ],
        },
        orderBy: { gameweek: "desc" },
        take: 5,
      });
      form = recent
        .map((f) => {
          const iAmHome = myEntryIds.includes(f.homeEntryId);
          const mine = iAmHome ? f.homePoints ?? 0 : f.awayPoints ?? 0;
          const theirs = iAmHome ? f.awayPoints ?? 0 : f.homePoints ?? 0;
          if (f.awayEntryId === null) return "W"; // bye
          return mine > theirs ? "W" : mine < theirs ? "L" : "D";
        })
        .reverse();
    }

    // Rank movement from the user's entries, which carry previousRank. Take the
    // largest positive swing so the Home "moved" figure is encouraging.
    let rankMove = 0;
    for (const e of entries) {
      if (e.previousRank && e.currentRank) {
        const swing = e.previousRank - e.currentRank;
        if (swing > rankMove) rankMove = swing;
      }
    }

    // Points per gameweek for the Home stats chart. One row per gameweek.
    const scoreRows = await prisma.gwScore.findMany({
      where: { entry: { userId } },
      select: { gameweek: true, points: true },
      orderBy: { gameweek: "asc" },
    });
    const gwMap = new Map<number, number>();
    for (const r of scoreRows) if (!gwMap.has(r.gameweek)) gwMap.set(r.gameweek, r.points);
    const pointsSeries = Array.from(gwMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([gameweek, points]) => ({ gameweek, points }));

    let bestGw: { gameweek: number; points: number } | null = null;
    let worstGw: { gameweek: number; points: number } | null = null;
    for (const pt of pointsSeries) {
      if (!bestGw || pt.points > bestGw.points) bestGw = pt;
      if (!worstGw || pt.points < worstGw.points) worstGw = pt;
    }
    const avgPoints = pointsSeries.length
      ? Math.round(pointsSeries.reduce((a, b) => a + b.points, 0) / pointsSeries.length)
      : 0;

    res.json({
      name: user.displayName,
      team: user.fplTeamName,
      avatarId: user.avatarId,
      linked: !!user.fplTeamId,
      currentGameweek,
      deadline,
      gameweekPoints,
      hits,
      gameweekHigh,
      isGameweekWinner,
      seasonPoints: user.totalPoints,
      platformRank: user.platformRank,
      rankMove,
      best: best
        ? { name: best.name, position: best.position, total: best.total }
        : null,
      nextFixture,
      form,
      pointsSeries,
      bestGw,
      worstGw,
      avgPoints,
      leagues: leagues.sort((a, b) => a.position - b.position),
    });
  } catch (e) {
    next(e);
  }
});
