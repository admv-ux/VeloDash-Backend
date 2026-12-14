import { Request, Response, NextFunction } from "express";
import { AppDataSource } from "../db/data-source";
import { User, UserStatus } from "../models/user";
import { UserRole, RoleStatus } from "../models/user-role";
import { Role, RoleType } from "../models/role";
import { validatePhoneNumber } from "../utils/phone-validator";
import { createServiceLogger } from "../utils/logger";
import { bearerFrom, verifySessionToken, adminRequiresToken } from "../utils/session-token";
import { isDemoNumber } from "../config/demo-access";

const log = createServiceLogger("RoleMiddleware");

export interface AuthRequest extends Request {
  user?: {
    id: string;
    phoneNumber: string;
    email?: string | null;
    roles: {
      name: string;
      allowedCountries?: string[];
      allowedCities?: string[];
    }[];
  };
}

type UserAuthResult = {
  user?: any;
  phoneNumber?: string;
  phoneValidation?: { valid: boolean; formatted?: string; error?: string };
  error?: { status: number; message: string; details?: any };
  /** True when the caller proved who they are with a signed session token. */
  viaToken?: boolean;
};

/** Roles that must never be reachable on an unproven identity. */
const PRIVILEGED_ROLES = ["admin", "super_admin"];

const getUserFromRequest = async (req: AuthRequest): Promise<UserAuthResult> => {
  // A signed session is the real credential. It is checked first so that a
  // caller who has one is never identified by a guessable phone number.
  const claims = verifySessionToken(bearerFrom(req.headers as unknown as Record<string, unknown>));
  if (claims) {
    const tokenUser = await AppDataSource.getRepository(User).findOne({
      where: { id: claims.uid },
      relations: ["userRoles", "userRoles.role"],
    });
    if (!tokenUser) {
      return { error: { status: 401, message: "Session is no longer valid" } };
    }
    const identifier = tokenUser.phoneNumber || tokenUser.id;
    return {
      user: tokenUser,
      phoneNumber: identifier,
      phoneValidation: { valid: true, formatted: identifier },
      viaToken: true,
    };
  }

  const rawQueryPhone = req.query?.phoneNumber;
  const queryPhone = Array.isArray(rawQueryPhone) ? rawQueryPhone[0] : rawQueryPhone;
  let phoneNumber = (req.body.phoneNumber || req.body.phone || queryPhone || req.headers['x-user-phone']) as string;
  
  // Clean up stringified 'undefined' or 'null' that might come from some frontend fetch implementations
  if (phoneNumber === 'undefined' || phoneNumber === 'null') {
    phoneNumber = '';
  }

  // The hardcoded guest bypass that used to sit here created a user with an
  // approved admin role from nothing but a known phone string. It is gone.
  // Demo access is now an ordinary account plus DEMO_PHONE_NUMBERS, and it
  // gets whatever roles that account actually holds, which is not admin.

  if (!phoneNumber) {
    return { error: { status: 400, message: "phoneNumber required in body or x-user-phone header" } };
  }

  // Apple Sign-In users have no phone number - their UUID is stored as the auth identifier
  const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (UUID_REGEX.test(phoneNumber)) {
    const userRepository = AppDataSource.getRepository(User);
    const user = await userRepository.findOne({
      where: { id: phoneNumber },
      relations: ["userRoles", "userRoles.role"]
    });
    if (!user) {
      return { error: { status: 404, message: "User not found" } };
    }
    return { user, phoneNumber, phoneValidation: { valid: true, formatted: phoneNumber } };
  }

  // A configured demo number is not a real subscriber line, so it fails
  // format validation. Skip only the format check: the account is then looked
  // up, and admitted, exactly like anyone else, with whatever roles it holds.
  const skipFormatCheck = isDemoNumber(phoneNumber);

  // Validate phone number format
  const phoneValidation = skipFormatCheck
    ? { valid: true, formatted: phoneNumber }
    : validatePhoneNumber(phoneNumber);
  if (!phoneValidation.valid) {
    return {
      error: {
        status: 400,
        message: "Invalid phone number format",
        details: phoneValidation.error
      }
    };
  }

  const userRepository = AppDataSource.getRepository(User);

  // Try multiple formats to find the user
  const possibleFormats = [phoneValidation.formatted, phoneNumber];
  if (phoneNumber.startsWith('+')) {
    possibleFormats.push(phoneNumber.substring(1));
  }
  if (phoneValidation.formatted?.startsWith('+')) {
    possibleFormats.push(phoneValidation.formatted.substring(1));
  }

  const uniqueFormats = [...new Set(possibleFormats.filter(f => !!f))];

  const user = await userRepository.findOne({
    where: uniqueFormats.map(fmt => ({ phoneNumber: fmt })),
    relations: ["userRoles", "userRoles.role"]
  });

  if (!user) {
    return { error: { status: 404, message: "User not found" } };
  }

  return {
    user,
    phoneNumber,
    phoneValidation
  };
};

export const requireAuth = async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const result = await getUserFromRequest(req);
    if (result.error) {
      return res.status(result.error.status).json({
        message: result.error.message,
        error: result.error.details
      });
    }

    const { user, phoneValidation } = result;
    if (!user || !phoneValidation || !phoneValidation.formatted) {
       return res.status(500).json({ message: "Invalid user state" });
    }

    // Attach user to request
    (req as any).user = {
      id: user.id,
      phoneNumber: phoneValidation.formatted,
      email: (user as User).email,
      roles: (user as User).userRoles?.filter(ur => ur.status === RoleStatus.APPROVED && ur.role).map(ur => ({
        name: ur.role.name,
        allowedCountries: ur.allowedCountries,
        allowedCities: ur.allowedCities
      })) || []
    };

    next();
  } catch (error) {
    log.error("Auth check error", { 
      error: (error as Error).message, 
      stack: (error as Error).stack,
      url: req.url,
      method: req.method,
      phone: req.headers['x-user-phone']
    });
    return res.status(500).json({ message: "Auth check failed", details: (error as Error).message });
  }
};

export const requireRole = (requiredRoles: string[]) => {
  return async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
      const result = await getUserFromRequest(req);
      if (result.error) {
        return res.status(result.error.status).json({
          message: result.error.message,
          error: result.error.details
        });
      }

      const { user, phoneNumber, phoneValidation } = result;

      if (!user || !phoneValidation || !phoneValidation.formatted) {
        return res.status(500).json({ message: "Invalid user state" });
      }

      // Admin on an unproven identity is the whole breach: a known phone
      // number used to be enough to read every customer record. Once the
      // dashboard and app ship tokens this is switched on and the legacy
      // header stops being accepted anywhere privileged.
      // every, not some. Several ordinary app routes list admin alongside
      // buyer/driver/merchant (search, products, ratings), and gating those
      // would have logged every app user out of the shop. A route is only an
      // admin route when nothing but an admin role can reach it.
      const wantsPrivilege =
        requiredRoles.length > 0 && requiredRoles.every(r => PRIVILEGED_ROLES.includes(r));
      if (wantsPrivilege && adminRequiresToken() && !result.viaToken) {
        log.warn("Privileged route refused: no session token", {
          url: req.originalUrl,
          required: requiredRoles,
        });
        return res.status(401).json({
          message: "Sign in again to continue",
          code: "session_token_required",
        });
      }

      // Check if user has any of the required roles and is APPROVED
      const hasRequiredRole = (user as User).userRoles?.some(
        ur => requiredRoles.includes(ur.role.name) && ur.status === RoleStatus.APPROVED
      );

      if (!hasRequiredRole) {
        console.log(`Role check failed for user ${phoneNumber}. Roles required: ${requiredRoles}. User has roles:`, (user as User).userRoles?.map(ur => ({ role: ur.role.name, status: ur.status })));
        return res.status(403).json({
          message: "User does not have required role",
          required: requiredRoles,
          userRoles: (user as User).userRoles?.map(ur => ({
            role: ur.role.name,
            status: ur.status
          })) || []
        });
      }

      // Attach user to request
      (req as any).user = {
        id: user.id,
        phoneNumber: phoneValidation.formatted,
        email: (user as User).email,
        roles: (user as User).userRoles.filter(ur => ur.status === RoleStatus.APPROVED).map(ur => ({
          name: ur.role.name,
          allowedCountries: ur.allowedCountries,
          allowedCities: ur.allowedCities
        }))
      };
      next();
    } catch (error) {
      log.error("Role check error", { error: (error as Error).message });
      return res.status(500).json({ message: "Role check failed" });
    }
  };
};
