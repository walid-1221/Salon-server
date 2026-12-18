import { fromNodeHeaders } from "better-auth/node";
import { ObjectId } from "mongodb";

import { getAuth } from "../auth.js";
import { getDb } from "../db.js";

function toObjectId(id) {
  if (!id) return null;
  const value = String(id);
  if (ObjectId.isValid(value) && String(new ObjectId(value)) === value) {
    return new ObjectId(value);
  }
  return null;
}

async function getFreshUserById(id) {
  const db = getDb();
  const raw = String(id || "").trim();
  if (!raw) return null;

  const objectId = toObjectId(raw);
  let user = null;

  if (objectId) {
    user = await db.collection("users").findOne({ _id: objectId });
  }
  if (!user) {
    user = await db.collection("users").findOne({ _id: raw });
  }
  if (!user) {
    user = await db.collection("users").findOne({ id: raw });
  }

  return user;
}

function normalizeUser(user) {
  if (!user) return null;
  return {
    id: String(user._id ?? user.id ?? ""),
    email: user.email || "",
    name: user.name || "",
    role: user.role === "admin" ? "admin" : "customer",
    isBlocked: user.isBlocked === true,
    // keep extra fields some legacy routes may read
    image: user.image || "",
    phone: user.phone || "",
    premium: user.premium === true,
  };
}

function unauthorized(res) {
  return res.status(401).json({ ok: false, error: "Authentication required." });
}

function blocked(res) {
  return res.status(403).json({ ok: false, error: "Your account is blocked." });
}

/**
 * Resolve the current Better Auth session from the incoming request.
 * Better Auth is the only auth source (no custom JWT/session parsing).
 */
export async function readSession(req) {
  try {
    const auth = await getAuth();

    // better-auth/node provides fromNodeHeaders(); fall back safely if needed.
    const headers = typeof fromNodeHeaders === "function"
      ? fromNodeHeaders(req.headers)
      : new Headers(
          Object.entries(req.headers || {}).flatMap(([key, value]) => {
            if (value === undefined) return [];
            if (Array.isArray(value)) return value.map((v) => [key, String(v)]);
            return [[key, String(value)]];
          })
        );

    const session = await auth.api.getSession({ headers });
    if (!session?.user?.id) return null;

    const dbUser = await getFreshUserById(session.user.id);
    if (!dbUser) return null;

    return {
      session: session.session ?? null,
      user: normalizeUser(dbUser),
      rawUser: dbUser,
    };
  } catch {
    return null;
  }
}

export async function optionalAuth(req, _res, next) {
  const resolved = await readSession(req);
  req.session = resolved?.session ?? null;
  req.user = resolved?.user ?? null;
  next();
}

export async function authenticate(req, res, next) {
  const resolved = await readSession(req);

  if (!resolved?.user) {
    return unauthorized(res);
  }

  if (resolved.user.isBlocked === true) {
    return blocked(res);
  }

  req.session = resolved.session;
  // Attach the exact shape required by protected APIs.
  req.user = {
    id: resolved.user.id,
    email: resolved.user.email,
    name: resolved.user.name,
    role: resolved.user.role,
    isBlocked: resolved.user.isBlocked,
    // non-breaking extras
    image: resolved.user.image,
    phone: resolved.user.phone,
    premium: resolved.user.premium,
  };

  next();
}

export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) {
      return unauthorized(res);
    }

    const role = req.user.role === "admin" ? "admin" : "customer";
    if (!roles.includes(role)) {
      const msg = roles.includes("admin") && roles.length === 1
        ? "Admin access required."
        : roles.includes("customer") && roles.length === 1
          ? "Customer access required."
          : "You do not have permission to do this.";
      return res.status(403).json({ ok: false, error: msg });
    }

    next();
  };
}

// Required named exports (compatibility with existing routes)
export const requireAuth = authenticate;
export const requireAdmin = requireRole("admin");
export const requireCustomer = requireRole("customer");

// Legacy/optional exports kept for compatibility with other existing routes
export function requirePremium(req, res, next) {
  if (req.user?.premium !== true) {
    return res.status(403).json({
      ok: false,
      code: "PREMIUM_REQUIRED",
      error: "Premium membership is required.",
    });
  }
  next();
}

export function isAdmin(user) {
  return (user?.role || "customer") === "admin";
}

export function isCustomer(user) {
  return (user?.role || "customer") === "customer";
}
