/**
 * Who has Clashd Analysis, and why.
 *
 * The server decides this, never the client. The app may hold a RevenueCat
 * customerInfo object, but it is only ever a hint that we should re-read;
 * every gate in the API goes through getEntitlement below.
 *
 * Four ways to hold Analysis:
 *   PREVIEW  every account, while CLASHD_FREE_PREVIEW is on (pre-launch)
 *   TRIAL    a new account's first fortnight, free and without a card
 *   APPLE    an App Store subscription, monthly or yearly
 *   GOOGLE   the same through Play
 *   COMP     granted by an admin (press, partners, support goodwill)
 *
 * A Club pass is NOT one of them. Club keeps an imported league running for a
 * season; Analysis is bought by a manager for themselves. Two products, two
 * reasons to buy, and one never grants the other. The club field below is
 * reported so a screen can say "this league is covered to May", not to open
 * anything.
 */
import { prisma } from "../utils/prisma";

export type EntitlementSource =
  | "PREVIEW" | "TRIAL" | "APPLE" | "GOOGLE" | "COMP" | "NONE";

/** How long a new account gets Analysis free, with no card and no purchase. */
export const TRIAL_DAYS = 14;

/** The moment a trial starting now would end. */
export function trialEndFrom(start: Date = new Date()): Date {
  return new Date(start.getTime() + TRIAL_DAYS * 86_400_000);
}

export interface Entitlement {
  pro: boolean;
  source: EntitlementSource;
  /** When access lapses. Null for PREVIEW and COMP with no end date. */
  until: Date | null;
  willRenew: boolean;
  productId: string | null;
  club: {
    leagueId: string;
    leagueName: string;
    season: string;
    seats: number;
    activeUntil: Date;
  } | null;
}

const NONE: Entitlement = {
  pro: false, source: "NONE", until: null, willRenew: false, productId: null, club: null,
};

/** The pre-launch switch. Set CLASHD_FREE_PREVIEW=false on Railway to start charging. */
export function freePreview(): boolean {
  return (process.env.CLASHD_FREE_PREVIEW ?? "true").toLowerCase() !== "false";
}

/* ── the product catalogue ──────────────────────────────────────────────
   These ids must match App Store Connect and Play Console exactly.        */

export const PRO_PRODUCTS: Record<string, { period: "MONTH" | "YEAR"; pence: number }> = {
  clashd_pro_monthly: { period: "MONTH", pence: 299 },
  clashd_pro_yearly:  { period: "YEAR",  pence: 2999 },
};

/* These three were deleted from App Store Connect on 14 December 2026, before
   the 1.0 submission, so that only the two Analysis subscriptions went to
   review. Nothing reaches them in the meantime: ClubAccessBand returns null
   unless a league has an importGroupId, and imports are off in the shipping
   build.

   When Club comes back, recreate the products under EXACTLY these ids. A
   product id is burned permanently once used, so if App Store Connect will
   not reuse one, change the key here to match the new id instead. The two
   sides must agree or the entitlement lookup fails without saying why.       */
export const CLUB_PRODUCTS: Record<string, { seats: number; pence: number }> = {
  clashd_club_10: { seats: 10, pence: 2000 },
  clashd_club_25: { seats: 25, pence: 4500 },
  clashd_club_50: { seats: 50, pence: 8000 },
};

/** The cheapest Club band that covers a league of this size. */
export function clubBandFor(managers: number) {
  const bands = Object.entries(CLUB_PRODUCTS)
    .map(([productId, b]) => ({ productId, ...b }))
    .sort((a, b) => a.seats - b.seats);
  return bands.find((b) => managers <= b.seats) ?? null;
}

export function isProProduct(productId?: string | null) {
  return !!productId && productId in PRO_PRODUCTS;
}
export function isClubProduct(productId?: string | null) {
  return !!productId && productId in CLUB_PRODUCTS;
}

/* ── the answer ─────────────────────────────────────────────────────── */

/** The fields the rule below reads. Nothing else about a user matters to it. */
export type ProFields = {
  proUntil: Date | null;
  proSource: string;
  proProductId: string | null;
  proWillRenew: boolean;
  trialEndsAt: Date | null;
  comped: boolean;
};

/**
 * Does this account hold Analysis, and on what grounds?
 *
 * Deliberately free of the database so the rule can be read in one place and
 * tested on its own - see scripts/check-entitlements.ts. Returns null when
 * none of these grounds apply, which is the caller's cue to look for a Club
 * pass before reporting nothing.
 *
 * Order matters. A live subscription is reported ahead of a comp so that an
 * account which is both is described truthfully as paying.
 */
export function decideEntitlement(user: ProFields, now: Date): Entitlement | null {
  // A subscription still in date wins: it is this manager's own.
  if (user.proUntil && user.proUntil > now && user.proSource !== "NONE" && user.proSource !== "CLUB") {
    return {
      pro: true,
      source: user.proSource as EntitlementSource,
      until: user.proUntil,
      willRenew: user.proWillRenew,
      productId: user.proProductId,
      club: null,
    };
  }

  // A comp. This used to be stored as proSource alone, which a purchase
  // overwrote and a lapsed purchase then set to NONE - quietly destroying the
  // comp and putting a comped tester behind the paywall. The second half of
  // this test keeps the comps granted before that was fixed working, and can
  // come out once they have all been migrated across.
  if (user.comped || (user.proSource === "COMP" && !user.proUntil)) {
    return { ...NONE, pro: true, source: "COMP" };
  }

  // The free fortnight. Checked after a real subscription so that somebody who
  // pays during their trial is reported as a paying customer rather than as a
  // trialist, which matters both for what the app tells them and for knowing
  // how many people actually converted.
  if (user.trialEndsAt && user.trialEndsAt > now) {
    return { ...NONE, pro: true, source: "TRIAL", until: user.trialEndsAt };
  }

  return null;
}

export async function getEntitlement(userId: string): Promise<Entitlement> {
  if (freePreview()) {
    return { ...NONE, pro: true, source: "PREVIEW" };
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      proUntil: true, proSource: true, proProductId: true, proWillRenew: true,
      trialEndsAt: true, comped: true,
    },
  });
  if (!user) return { ...NONE };

  const now = new Date();
  const held = decideEntitlement(user, now);
  if (held) return held;

  // A Club pass does not grant Analysis. It is reported here only so the app
  // can tell somebody which of their leagues is paid for and until when.
  const club = await coveringClubPass(userId, now);
  return {
    ...NONE,
    club: club
      ? {
          leagueId: club.leagueId,
          leagueName: club.leagueName,
          season: club.season,
          seats: club.seats,
          activeUntil: club.activeUntil,
        }
      : null,
  };
}

/**
 * A Club pass covers the first `seats` managers to have joined that league,
 * ordered by when they joined. Deterministic, and it never silently drops
 * somebody who was covered last week because a newcomer arrived.
 */
async function coveringClubPass(userId: string, now: Date) {
  const entries = await prisma.entry.findMany({
    where: { userId },
    select: { leagueId: true },
  });
  if (!entries.length) return null;

  const passes = await prisma.clubPass.findMany({
    where: {
      leagueId: { in: entries.map((e) => e.leagueId) },
      cancelledAt: null,
      activeUntil: { gt: now },
    },
    include: { league: { select: { name: true } } },
  });

  for (const pass of passes) {
    const covered = await prisma.entry.findMany({
      where: { leagueId: pass.leagueId },
      orderBy: { joinedAt: "asc" },
      take: pass.seats,
      select: { userId: true },
    });
    if (covered.some((e) => e.userId === userId)) {
      return {
        leagueId: pass.leagueId,
        leagueName: pass.league.name,
        season: pass.season,
        seats: pass.seats,
        activeUntil: pass.activeUntil,
        productId: pass.productId,
      };
    }
  }
  return null;
}

/** Shorthand for route handlers that only need the yes or no. */
export async function hasPro(userId: string): Promise<boolean> {
  return (await getEntitlement(userId)).pro;
}
