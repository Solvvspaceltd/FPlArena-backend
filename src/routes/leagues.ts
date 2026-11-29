import { Router } from "express";
import { prisma } from "../utils/prisma";
import { placeUnassignedEntries } from "../services/lateJoiners";
import { joinImportedSuite } from "../services/leagueImport";
import { authenticate, AuthRequest } from "../middleware/authenticate";
import { requireAdmin } from "../middleware/requireAdmin";
import { generateInviteCode } from "../utils/inviteCode";
import { AppError } from "../utils/AppError";
import { withRank } from "../utils/ranking";
import { accessSummary } from "../services/leagueAccess";

export const leaguesRouter = Router();

/**
 * How many distinct managers may play in Clashd's own competitions.
 *
 * Signing up is not capped, and neither is importing your own mini-league -
 * bring as many people as you like, those leagues are yours. This is a limit on
 * the competitions Clashd runs and funds prizes for, so the cost of running
 * them is known in advance rather than discovered.
 *
 * Counted across all of them together, not per competition: somebody in six
 * Clashd leagues is one person, and the figure that matters is how many people
 * we are on the hook for.
 */
// 2000 for the first season. The number the sync can actually serve is what
// should move this, not ambition: watch the calls-per-manager figure in the
// pass log before raising it again.
const CLASHD_PLAYER_CAP = parseInt(process.env.CLASHD_PLAYER_CAP || "2000", 10);

/** Distinct managers currently in any Clashd-run competition. */
async function clashdPlayerCount(): Promise<number> {
  const own = await prisma.league.findMany({
    where: { importGroupId: null },
    select: { id: true },
  });
  if (!own.length) return 0;
  const players = await prisma.entry.findMany({
    where: { leagueId: { in: own.map((l) => l.id) } },
    select: { userId: true },
    distinct: ["userId"],
  });
  return players.length;
}

/** Exposed so the app can show how many places are left rather than guess. */
leaguesRouter.get("/capacity", authenticate, async (_req, res, next) => {
  try {
    const used = await clashdPlayerCount();
    res.json({ used, cap: CLASHD_PLAYER_CAP, remaining: Math.max(0, CLASHD_PLAYER_CAP - used) });
  } catch (e) { next(e); }
});

// Browse all leagues (authenticated users)
leaguesRouter.get("/", authenticate, async (req: AuthRequest, res, next) => {
  try {
    // The user's own entries, with score and division for both positions.
    const myEntries = await prisma.entry.findMany({
      where: { userId: req.userId },
      select: { leagueId: true, totalPoints: true, leaguePoints: true, divisionId: true },
    });

    // What this account is allowed to see.
    //
    // This used to be an unfiltered findMany, which handed every signed-in
    // manager the whole platform: every imported mini-league's name, its entry
    // count and the display name of whoever imported it. An imported suite is
    // private to the mini-league it came from, so it is listed only to somebody
    // who has an entry in it. Clashd's own competitions (importGroupId null)
    // are the public lobby and stay visible to all.
    //
    // Admins still get everything, because the admin panel lists leagues
    // through this same endpoint.
    const isAdmin = req.userRole === "ADMIN";
    const leagues = await prisma.league.findMany({
      where: isAdmin
        ? undefined
        : {
            OR: [
              { importGroupId: null },
              { id: { in: myEntries.map(e => e.leagueId) } },
            ],
          },
      include: {
        _count: { select: { entries: true } },
        createdBy: { select: { displayName: true } },
      },
      orderBy: { createdAt: "desc" },
    });
    const mine = new Map(myEntries.map(e => [e.leagueId, e.totalPoints]));

    // Overall (points) and table (W/D/L) position per joined league.
    const positions = new Map<string, number>();
    const tablePositions = new Map<string, number>();
    for (const e of myEntries) {
      const above = await prisma.entry.count({
        where: { leagueId: e.leagueId, totalPoints: { gt: e.totalPoints } },
      });
      positions.set(e.leagueId, above + 1);
      if (e.divisionId) {
        const aboveTable = await prisma.entry.count({
          where: { divisionId: e.divisionId, leaguePoints: { gt: e.leaguePoints } },
        });
        tablePositions.set(e.leagueId, aboveTable + 1);
      }
    }

    res.json(leagues.map(l => ({
      ...l,
      entryCount: l._count.entries,
      joined: mine.has(l.id),
      myPosition: positions.get(l.id) || null,
      myTablePosition: tablePositions.get(l.id) || null,
    })));
  } catch (e) { next(e); }
});

// League detail + leaderboard
leaguesRouter.get("/:id", authenticate, async (req: AuthRequest, res, next) => {
  try {
    const league = await prisma.league.findUnique({
      where: { id: req.params.id },
      include: {
        entries: {
          include: { user: { select: { displayName: true, fplTeamName: true, avatarUrl: true } } },
          orderBy: { totalPoints: "desc" },
        },
        _count: { select: { entries: true } },
      },
    });
    if (!league) throw new AppError("League not found", 404);

    // Same rule as the list: Clashd's own competitions are the public lobby and
    // anybody signed in may look at one before joining, but an imported suite is
    // private to its mini-league. This page carries the full roster - display
    // name, FPL team name and avatar of every member - so a non-member reading
    // an imported table is reading somebody's group out of their own league.
    //
    // Nobody needs this to join. Joining is by invite code (POST /join), and a
    // code puts you in the suite, which gives you the entry this check wants.
    if (league.importGroupId && req.userRole !== "ADMIN") {
      const mine = await prisma.entry.findFirst({
        where: { leagueId: league.id, userId: req.userId },
        select: { id: true },
      });
      // 404 and not 403: whether a competition exists is not this caller's
      // business either.
      if (!mine) throw new AppError("League not found", 404);
    }

    // Level on points means level in the table. Ranking by position in the
    // array handed one of them the higher place on nothing but the order the
    // database returned.
    const leaderboard = withRank(league.entries, (e) => e.totalPoints).map((e) => ({
      rank: e.rank,
      entryId: e.id,
      userId: e.userId,
      displayName: e.user.displayName,
      fplTeamName: e.user.fplTeamName,
      avatarUrl: e.user.avatarUrl,
      totalPoints: e.totalPoints,
      previousRank: e.previousRank,
      movement: e.previousRank ? e.previousRank - e.rank : 0,
    }));

    // An imported competition carries its group's paywall state, so a client
    // can explain a paused table rather than showing one that mysteriously
    // stopped moving. Null for Clashd's own competitions, which are always free.
    const access = league.importGroupId
      ? await accessSummary(league.importGroupId)
      : null;

    res.json({
      ...league, entries: undefined, leaderboard,
      entryCount: league._count.entries,
      access,
    });
  } catch (e) { next(e); }
});

// Join via invite code
leaguesRouter.post("/join", authenticate, async (req: AuthRequest, res, next) => {
  try {
    const { inviteCode } = req.body;
    if (!inviteCode) throw new AppError("Invite code required");

    const user = await prisma.user.findUnique({ where: { id: req.userId } });
    if (!user?.fplTeamId) throw new AppError("Link your FPL team before joining a league");

    // An imported group's code puts you into the whole Clashd suite for that
    // group, not one table. Members enter one code and they are in all of them.
    const raw = String(inviteCode).trim();
    if (raw.toLowerCase().startsWith("i")) {
      const suite = await joinImportedSuite(req.userId!, raw);
      // A group that is paused or full says so, rather than silently failing
      // through to the single-league lookup below and reporting a bad code.
      if ((suite as any).blocked) throw new AppError((suite as any).blocked, 403);
      if (suite.joined) {
        await prisma.notification.create({
          data: {
            userId: req.userId!,
            title: "You're in",
            body: `You joined ${suite.joined} competitions with your group. Good luck.`,
            type: "league_update",
          },
        });
        return res.status(201).json({
          message: `Joined ${suite.joined} competitions`,
          competitions: suite.joined,
        });
      }
    }

    const league = await prisma.league.findUnique({ where: { inviteCode: inviteCode.toUpperCase() } });
    if (!league) throw new AppError("Invalid invite code", 404);
    if (league.status === "COMPLETED") throw new AppError("This league has ended");

    const existing = await prisma.entry.findUnique({
      where: { userId_leagueId: { userId: req.userId!, leagueId: league.id } },
    });
    if (existing) throw new AppError("Already in this league", 409);

    // The cap applies to Clashd's own competitions only. An imported league is
    // the group's own and never counts against it. Somebody already playing in
    // another Clashd competition is already counted, so joining a second one is
    // always allowed - the limit is on people, not entries.
    if (!league.importGroupId) {
      const alreadyPlaying = await prisma.entry.findFirst({
        where: { userId: req.userId!, league: { importGroupId: null } },
        select: { id: true },
      });
      if (!alreadyPlaying) {
        const used = await clashdPlayerCount();
        if (used >= CLASHD_PLAYER_CAP) {
          throw new AppError(
            `Clashd's own competitions are full for this season - ${CLASHD_PLAYER_CAP} ` +
            `managers. You can still import your own mini-league and play that with ` +
            `your group, and there is no limit on those.`,
            403
          );
        }
      }
    }

    const entry = await prisma.entry.create({
      data: { userId: req.userId!, leagueId: league.id },
    });

    // Place them into a division straight away, so a late joiner has fixtures
    // from the next gameweek rather than sitting in the league unable to play.
    // Fire and forget: a placement failure must never block the join.
    placeUnassignedEntries(league.id).catch((e) =>
      console.error("[divisions] placement after join failed", e)
    );

    // Notify all league members
    await prisma.notification.create({
      data: {
        userId: req.userId!,
        title: "League joined",
        body: `You joined ${league.name}. Good luck!`,
        type: "league_update",
        metadata: { leagueId: league.id },
      },
    });

    res.status(201).json({ message: `Joined ${league.name}`, entry });
  } catch (e) { next(e); }
});

// My leagues
leaguesRouter.get("/my/list", authenticate, async (req: AuthRequest, res, next) => {
  try {
    const entries = await prisma.entry.findMany({
      where: { userId: req.userId! },
      include: {
        league: { include: { _count: { select: { entries: true } } } },
      },
      orderBy: { joinedAt: "desc" },
    });

    res.json(entries.map(e => ({
      entryId: e.id,
      leagueId: e.league.id,
      leagueName: e.league.name,
      leagueStatus: e.league.status,
      inviteCode: e.league.inviteCode,
      prizeInfo: e.league.prizeInfo,
      totalPoints: e.totalPoints,
      currentRank: e.currentRank,
      entryCount: e.league._count.entries,
      season: e.league.season,
    })));
  } catch (e) { next(e); }
});

// GW scores for a league
leaguesRouter.get("/:id/gameweek/:gw", authenticate, async (_req, res, next) => {
  try {
    const { id, gw } = _req.params;
    const scores = await prisma.gwScore.findMany({
      where: { leagueId: id, gameweek: parseInt(gw) },
      include: {
        entry: { include: { user: { select: { displayName: true, fplTeamName: true } } } },
      },
      orderBy: { points: "desc" },
    });
    res.json(withRank(scores, (x) => x.points).map((s) => ({ ...s })));
  } catch (e) { next(e); }
});

// ── Admin routes ────────────────────────────────────────────────

// Create league (admin only)
leaguesRouter.post("/", authenticate, requireAdmin, async (req: AuthRequest, res, next) => {
  try {
    const { name, description, season, startGameweek, endGameweek, prizeInfo } = req.body;
    if (!name || !season || !startGameweek || !endGameweek)
      throw new AppError("name, season, startGameweek, endGameweek required");

    const league = await prisma.league.create({
      data: {
        name, description, season, prizeInfo,
        startGameweek: parseInt(startGameweek),
        endGameweek: parseInt(endGameweek),
        inviteCode: generateInviteCode(),
        createdById: req.userId!,
      },
    });
    res.status(201).json(league);
  } catch (e) { next(e); }
});

// Update league status (admin only)
leaguesRouter.patch("/:id/status", authenticate, requireAdmin, async (req, res, next) => {
  try {
    const { status } = req.body;
    if (!["UPCOMING", "ACTIVE", "COMPLETED"].includes(status))
      throw new AppError("Invalid status");
    const league = await prisma.league.update({
      where: { id: req.params.id },
      data: { status },
    });
    res.json(league);
  } catch (e) { next(e); }
});

/**
 * Update a league you created. Scoped ownership, not global admin: whoever
 * imports or creates a league runs it.
 */
leaguesRouter.patch("/:id", authenticate, async (req: AuthRequest, res, next) => {
  try {
    const league = await prisma.league.findUnique({ where: { id: req.params.id } });
    if (!league) return next(new AppError("League not found.", 404));

    const me = await prisma.user.findUnique({
      where: { id: req.userId },
      select: { role: true },
    });
    const isOwner = league.createdById === req.userId;
    const isAdmin = me?.role === "ADMIN";
    if (!isOwner && !isAdmin) {
      return next(new AppError("Only the league owner can change this.", 403));
    }

    const { name, description, prizeInfo } = req.body as any;
    const updated = await prisma.league.update({
      where: { id: league.id },
      data: {
        ...(name && String(name).trim() ? { name: String(name).trim().slice(0, 80) } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(prizeInfo !== undefined ? { prizeInfo } : {}),
      },
    });

    res.json({ message: "League updated.", league: updated });
  } catch (e) {
    next(e);
  }
});

/** Remove a member from a league you own. */
leaguesRouter.delete("/:id/members/:entryId", authenticate, async (req: AuthRequest, res, next) => {
  try {
    const league = await prisma.league.findUnique({ where: { id: req.params.id } });
    if (!league) return next(new AppError("League not found.", 404));

    const me = await prisma.user.findUnique({
      where: { id: req.userId },
      select: { role: true },
    });
    if (league.createdById !== req.userId && me?.role !== "ADMIN") {
      return next(new AppError("Only the league owner can remove members.", 403));
    }

    const entry = await prisma.entry.findUnique({ where: { id: req.params.entryId } });
    if (!entry || entry.leagueId !== league.id) {
      return next(new AppError("That manager is not in this league.", 404));
    }
    if (entry.userId === league.createdById) {
      return next(new AppError("The league owner cannot be removed.", 400));
    }

    await prisma.gwScore.deleteMany({ where: { entryId: entry.id } });
    await prisma.entry.delete({ where: { id: entry.id } });

    res.json({ message: "Manager removed." });
  } catch (e) {
    next(e);
  }
});
