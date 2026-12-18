import "dotenv/config";
import express from "express";
import multer from "multer";
import { toNodeHandler } from "better-auth/node";

import { connectDb, closeDb, getDb } from "./src/db.js";
import { getAuth } from "./src/auth.js";
import { legacyRouter } from "./src/routes/legacy.js";
import { appointmentsRouter, usersRouter } from "./src/routes/dashboard.js";
import {
  adminAppointmentsRouter,
  adminServicesRouter,
  adminStatsRouter,
  adminTransactionsRouter,
  adminUsersRouter,
} from "./src/routes/admin.js";
import { appointmentPaymentsRouter, stripeRouter, stripeWebhookHandler } from "./src/routes/payments.js";
import { uploadsRouter } from "./src/routes/uploads.js";
import { publicServicesRouter } from "./src/routes/publicServices.js";

const app = express();
const port = Number(process.env.PORT) || 8000;

const allowedOrigins = (process.env.CLIENT_ORIGIN || "http://localhost:3000")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

// CORS with credentials so the Better Auth session cookie works cross-origin.
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && allowedOrigins.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, Accept, X-Requested-With"
  );

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }

  next();
});

async function start() {
  console.log("Connecting to MongoDB...");
  const db = await connectDb();
  console.log(`MongoDB connected: ${db?.databaseName || process.env.MONGODB_DB || "salonbook"}`);

  const auth = await getAuth();
  console.log("Better Auth initialized");

  // Better Auth must see the raw request before any body parser runs.
  app.all(/^\/api\/auth(?:\/.*)?$/, toNodeHandler(auth));

  // Stripe webhook must receive the RAW body (Buffer) for signature verification.
  // Mount it BEFORE express.json() and WITHOUT auth middleware.
  // Stripe does not send app auth tokens; verification is done via stripe-signature only.
  // Use app.all so no method falls through to the protected /payments router.
  app.all("/payments/webhook", express.raw({ type: "application/json" }), (req, res, next) => {
    if (req.method !== "POST") {
      return res.status(405).json({ ok: false, error: "Method not allowed. Stripe webhooks must use POST." });
    }
    return stripeWebhookHandler(req, res, next);
  });

  app.use(express.json({ limit: "1mb" }));

  app.get("/", (req, res) => {
    res.json({ ok: true, service: "salonbook-server", app: "SalonBook" });
  });

  app.get("/health", async (req, res) => {
    const db = getDb();
    const collections = await db.listCollections().toArray();
    res.json({
      ok: true,
      database: db.databaseName,
      collections: collections.map((collection) => collection.name),
    });
  });

  // Public salon routes (reviews only; legacy package/booking endpoints are retired).
  app.use(legacyRouter);

  // Public services (active only)
  app.use("/services", publicServicesRouter);

  // SalonBook dashboard API
  app.use("/appointments", appointmentsRouter);
  app.use("/users", usersRouter);
  app.use("/payments", appointmentPaymentsRouter);

  // Admin API
  app.use("/admin", adminStatsRouter);
  app.use("/admin/services", adminServicesRouter);
  app.use("/admin/appointments", adminAppointmentsRouter);
  app.use("/admin/transactions", adminTransactionsRouter);
  app.use("/admin", adminUsersRouter);

  // Utilities / legacy
  app.use("/uploads", uploadsRouter);
  app.use("/stripe", stripeRouter); // legacy (disabled)

  app.use((req, res) => {
    res.status(404).json({ ok: false, error: "Endpoint not found." });
  });

  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);

    if (error instanceof multer.MulterError) {
      const message =
        error.code === "LIMIT_FILE_SIZE"
          ? "Image is too large. Maximum size is 5 MB."
          : "Upload failed.";
      return res.status(400).json({ ok: false, error: message });
    }

    const status = Number(error.status || error.statusCode) || 500;
    if (status >= 500) {
      console.error(`[${req.method} ${req.originalUrl}]`, error);
    }

    res.status(status).json({
      ok: false,
      code: error.code,
      error: status >= 500 ? "Internal server error." : error.message,
    });
  });

  const server = app.listen(port, () => {
    console.log(`Server running on http://localhost:${port}`);
  });

  const shutdown = async () => {
    server.close(async () => {
      await closeDb().catch(() => {});
      process.exit(0);
    });
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

start().catch((error) => {
  console.error("Startup failed:", error);
  process.exit(1);
});

