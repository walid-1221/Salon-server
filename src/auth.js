import { betterAuth, APIError } from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { hashPassword, verifyPassword } from "better-auth/crypto";

import { connectDb, getClient } from "./db.js";

let authInstance;

function clientOrigin() {
  return process.env.CLIENT_ORIGIN || "http://localhost:3000";
}

function googleProvider() {
  const clientId = String(process.env.GOOGLE_CLIENT_ID || "").trim();
  const clientSecret = String(process.env.GOOGLE_CLIENT_SECRET || "").trim();
  if (!clientId || !clientSecret) return undefined;
  return { google: { clientId, clientSecret } };
}

/**
 * SalonBook password policy (server-side source of truth):
 * - at least 6 characters
 * - at least one uppercase letter
 * - at least one lowercase letter
 */
function assertStrongPassword(password) {
  if (typeof password !== "string" || password.length < 6) {
    throw new APIError("BAD_REQUEST", {
      message: "Password must be at least 6 characters.",
    });
  }
  if (!/[A-Z]/.test(password) || !/[a-z]/.test(password)) {
    throw new APIError("BAD_REQUEST", {
      message: "Password must contain at least one uppercase and one lowercase letter.",
    });
  }
}

export async function getAuth() {
  if (authInstance) return authInstance;

  const db = await connectDb();
  const provider = googleProvider();
  const isProduction = process.env.NODE_ENV === "production";
  const googleEnabled = Boolean(provider?.google);
  console.log(
    `[auth] Google OAuth ${googleEnabled ? "enabled" : "disabled"} (GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET ${googleEnabled ? "present" : "missing"}).`
  );

  authInstance = betterAuth({
    appName: "SalonBook",
    baseURL: String(process.env.BETTER_AUTH_URL || `http://localhost:${process.env.PORT || 8000}`).trim(),
    secret: process.env.BETTER_AUTH_SECRET,
    database: mongodbAdapter(db, {
      client: getClient(),
      transaction: false,
      // Better Auth models are pluralized: user -> users, session -> sessions, etc.
      usePlural: true,
    }),
    trustedOrigins: clientOrigin()
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 6,
    },
    password: {
      // Better Auth calls hash() before sign-up and password reset.
      hash: async (password) => {
        assertStrongPassword(password);
        return hashPassword(password);
      },
      verify: async ({ hash, password }) => verifyPassword({ hash, password }),
    },
    ...(provider ? { socialProviders: provider } : {}),
    user: {
      additionalFields: {
        role: {
          type: "string",
          required: false,
          defaultValue: "customer",
          // Clients can never submit a role; admin accounts are assigned separately.
          input: false,
        },
        isBlocked: {
          type: "boolean",
          required: false,
          defaultValue: false,
          input: false,
        },
        phone: {
          type: "string",
          required: false,
          defaultValue: "",
          input: true,
        },
        premium: {
          type: "boolean",
          required: false,
          defaultValue: false,
          input: false,
        },
      },
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => ({
            data: {
              ...user,
              // Public/social registration is always a customer.
              role: "customer",
              isBlocked: false,
              premium: false,
            },
          }),
        },
        update: {
          before: async (user) => {
            // Block privilege escalation through any profile update path.
            const { role, isBlocked, premium, premiumActivatedAt, premiumPaymentId, ...safe } = user;
            return { data: safe };
          },
        },
      },
    },
    advanced: {
      useSecureCookies: isProduction,
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: isProduction ? "none" : "lax",
        secure: isProduction,
      },
    },
  });

  return authInstance;
}
