import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { AppError } from "../utils/AppError";
import { tokenRetired } from "../utils/tokenCutoff";
import {
  checkAccountStanding,
  DEFAULT_REFUSAL,
  DEFAULT_REFUSAL_STATUS,
} from "../services/accountStatus";

export interface AuthRequest extends Request { userId?: string; userRole?: string; }

/**
 * Verify the token, then check the account is still allowed to act.
 *
 * The second half is new and it is the reason this is now async. Tokens last 30
 * days, so without a per-request check a suspended manager would keep playing
 * until their token expired. The check is cached for 30 seconds and invalidated
 * the moment an admin changes a status, so in practice it costs nothing and
 * takes effect at once. See services/accountStatus.ts.
 *
 * A non-active account gets 403, not 401. The distinction matters to the app: a
 * 401 sends somebody back to the login screen to try again, which is exactly the
 * wrong thing to do when the password was never the problem.
 */
export async function authenticate(req: AuthRequest, _res: Response, next: NextFunction) {
  const auth = req.headers.authorization;
  if (!auth?.startsWith("Bearer ")) return next(new AppError("Authentication required", 401));

  let decoded: any;
  try {
    decoded = jwt.verify(auth.slice(7), process.env.JWT_SECRET as string);
  } catch {
    return next(new AppError("Invalid or expired token", 401));
  }

  req.userId = decoded.userId;
  req.userRole = decoded.role;

  const standing = await checkAccountStanding(decoded.userId);
  if (!standing.ok) {
    return next(
      new AppError(
        standing.message || DEFAULT_REFUSAL,
        standing.httpStatus || DEFAULT_REFUSAL_STATUS
      )
    );
  }

  // Tokens are signed with a userId and nothing else, so decoded.role is always
  // undefined. The role comes from the standing cache instead, which is reading
  // the user row anyway.
  if (standing.role) req.userRole = standing.role;

  // A password change retires every token issued before it.
  //
  // This is what makes a password reset mean something. Without it a stolen
  // token stayed good for the rest of its 30 days no matter how fast the owner
  // changed their password, because nothing on the server ever looked at when
  // that happened. The schema has recorded passwordChangedAt from the start for
  // exactly this; it is now enforced.
  //
  // iat is whole seconds, floored, so a token minted in the same second as the
  // change could otherwise floor to just before it and be thrown out while
  // still legitimate. One second of slack covers that and costs nothing.
  if (tokenRetired(decoded.iat, standing.passwordChangedAt)) {
    return next(new AppError("Your password changed. Sign in again.", 401));
  }

  next();
}
