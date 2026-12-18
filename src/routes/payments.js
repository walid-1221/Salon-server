import { Router } from "express";
import Stripe from "stripe";
import { ObjectId } from "mongodb";

import { getDb } from "../db.js";
import { requireAuth, requireCustomer, requireRole } from "../middleware/auth.js";
import { httpError, isValidUrl, serialize, serializeMany } from "../utils/helpers.js";

const APPOINTMENT_PAYMENT_PURPOSE = "appointment_payment";

// Initialize Stripe at module load (dotenv must be loaded before this module is imported).
const STRIPE_SECRET_KEY = String(process.env.STRIPE_SECRET_KEY || "").trim();
const STRIPE_KEY_PRESENT = STRIPE_SECRET_KEY.length > 0;
const STRIPE_KEY_VALID_FORMAT = /^sk_(test|live)_/.test(STRIPE_SECRET_KEY);

let stripeClient = null;
if (!STRIPE_KEY_PRESENT) {
  console.warn("[stripe] STRIPE_SECRET_KEY present: false. Set STRIPE_SECRET_KEY in salonbook-server/.env");
} else if (!STRIPE_KEY_VALID_FORMAT) {
  console.warn("[stripe] STRIPE_SECRET_KEY present: true but format is invalid (must start with sk_test_ or sk_live_).");
} else {
  stripeClient = new Stripe(STRIPE_SECRET_KEY);
  console.log("[stripe] STRIPE_SECRET_KEY present: true (Stripe initialized).");
}

function getStripe() {
  if (!STRIPE_KEY_PRESENT) {
    throw httpError(500, "Stripe is not configured. Set STRIPE_SECRET_KEY in .env.");
  }
  if (!STRIPE_KEY_VALID_FORMAT) {
    throw httpError(500, "Stripe is not configured. STRIPE_SECRET_KEY must start with sk_test_ or sk_live_.");
  }
  if (!stripeClient) {
    throw httpError(500, "Stripe is not configured. Set STRIPE_SECRET_KEY in .env.");
  }
  return stripeClient;
}

function clientOrigin() {
  return process.env.CLIENT_ORIGIN || "http://localhost:3000";
}

function toObjectIdSafe(id) {
  const value = String(id || "").trim();
  if (!value) return null;
  if (ObjectId.isValid(value) && String(new ObjectId(value)) === value) return new ObjectId(value);
  if (ObjectId.isValid(value)) {
    try { return new ObjectId(value); } catch { return null; }
  }
  return null;
}

async function findAppointmentById(db, rawId) {
  const id = String(rawId || "").trim();
  if (!id) return null;
  const oid = toObjectIdSafe(id);
  if (oid) {
    const byOid = await db.collection("appointments").findOne({ _id: oid });
    if (byOid) return byOid;
  }
  const byString = await db.collection("appointments").findOne({ _id: id });
  if (byString) return byString;
  return db.collection("appointments").findOne({ id });
}

/**
 * Idempotent payment finalization used by the Stripe webhook (source of truth).
 * - Only marks paid when Stripe session is verified as paid.
 * - Uses stripeSessionId as idempotency key for the transactions upsert.
 * - Never marks cancelled appointments as paid.
 */
export async function markAppointmentPaidFromSession(session) {
  const db = getDb();
  const stripeSessionId = String(session?.id || "");
  const appointmentId = String(session?.metadata?.appointmentId || "").trim();
  const customerIdFromMeta = String(session?.metadata?.customerId || "").trim();

  if (!stripeSessionId.startsWith("cs_")) {
    return { ok: false, reason: "invalid_session_id" };
  }
  if (!appointmentId) {
    return { ok: false, reason: "missing_appointment_id" };
  }

  const appointment = await findAppointmentById(db, appointmentId);
  if (!appointment) {
    return { ok: false, reason: "appointment_not_found" };
  }

  const appointmentStatus = String(appointment.status || "").toLowerCase();
  if (appointmentStatus === "cancelled") {
    return { ok: false, reason: "appointment_cancelled", appointment };
  }
  // Checkout only permits confirmed appointments; a pending appointment must
  // not be finalized by a webhook.
  if (appointmentStatus !== "confirmed") {
    return { ok: false, reason: "appointment_not_confirmed", appointment };
  }

  const paymentIntentId =
    typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id || null;

  const amountTotal = Number(session.amount_total);
  const amount = Number.isFinite(amountTotal) ? amountTotal / 100 : Number(appointment.price ?? appointment.servicePrice ?? 0);
  const currency = String(session.currency || "usd").toLowerCase();
  const now = new Date();
  const resolvedAppointmentId = String(appointment._id);
  const resolvedCustomerId = String(customerIdFromMeta || appointment.customerId || "");

  // Idempotent transaction write keyed by Stripe session id (collection: transactions).
  const txResult = await db.collection("transactions").updateOne(
    { stripeSessionId },
    {
      $setOnInsert: {
        appointmentId: resolvedAppointmentId,
        customerId: resolvedCustomerId,
        amount,
        currency,
        stripeSessionId,
        status: "paid",
        createdAt: now,
        // Optional denormalized fields for admin UI convenience
        customerName: appointment.customerName || "",
        customerEmail: appointment.customerEmail || "",
        serviceName: appointment.serviceName || "",
        appointmentDate: appointment.appointmentDate || "",
        appointmentTime: appointment.appointmentTime || appointment.timeSlot || "",
        serviceId: appointment.serviceId ? String(appointment.serviceId) : "",
        stripePaymentIntentId: paymentIntentId,
      },
    },
    { upsert: true }
  );

  console.log("[payments] transaction upsert", {
    stripeSessionId,
    appointmentId: resolvedAppointmentId,
    matched: txResult.matchedCount,
    upserted: txResult.upsertedCount,
  });

  // Idempotent appointment update (only if not cancelled).
  const apptFilter = appointment._id instanceof ObjectId ? { _id: appointment._id } : { _id: appointment._id };
  const apptResult = await db.collection("appointments").updateOne(
    { ...apptFilter, status: { $ne: "cancelled" } },
    {
      $set: {
        status: "confirmed",
        paymentStatus: "paid",
        paidAt: now,
        stripeSessionId,
        stripePaymentIntentId: paymentIntentId,
        updatedAt: now,
      },
    }
  );

  console.log("[payments] appointment marked paid", {
    appointmentId: resolvedAppointmentId,
    stripeSessionId,
    matched: apptResult.matchedCount,
    modified: apptResult.modifiedCount,
  });

  const updatedAppointment = await findAppointmentById(db, resolvedAppointmentId);
  const transaction = await db.collection("transactions").findOne({ stripeSessionId });

  return {
    ok: true,
    reason: "paid",
    appointment: updatedAppointment,
    transaction,
  };
}

/**
 * Stripe webhook (source of truth for payment confirmation).
 * IMPORTANT: This handler must receive the raw request body (Buffer) for signature verification.
 * Mount it in index.js BEFORE express.json().
 */
export async function stripeWebhookHandler(req, res) {
  const sig = req.headers["stripe-signature"];
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!webhookSecret) {
    console.error("[stripe-webhook] STRIPE_WEBHOOK_SECRET is missing.");
    return res.status(500).send("Webhook Error: STRIPE_WEBHOOK_SECRET is not configured");
  }

  let event;
  try {
    const stripe = getStripe();
    // req.body must be a raw Buffer (express.raw) for constructEvent to verify the signature.
    event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
  } catch (err) {
    console.error("[stripe-webhook] Signature verification failed:", err?.message || err);
    return res.status(400).send(`Webhook Error: Invalid signature`);
  }

  try {
    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded": {
        const session = event.data.object;

        // Only finalize when Stripe confirms payment is paid.
        if (session?.payment_status !== "paid") {
          console.log("[stripe-webhook] Session not paid yet, skipping DB update.", {
            type: event.type,
            sessionId: session?.id,
            paymentStatus: session?.payment_status,
          });
          break;
        }

        const appointmentId = String(session?.metadata?.appointmentId || "").trim();
        const customerId = String(session?.metadata?.customerId || "").trim();
        if (!appointmentId) {
          console.warn("[stripe-webhook] Missing appointmentId metadata; ignoring.", {
            type: event.type,
            sessionId: session?.id,
            customerId,
          });
          break;
        }

        const result = await markAppointmentPaidFromSession(session);
        if (!result.ok) {
          console.warn("[stripe-webhook] Payment not applied.", {
            type: event.type,
            sessionId: session?.id,
            appointmentId,
            reason: result.reason,
          });
        } else {
          console.log("[stripe-webhook] Appointment payment marked paid (idempotent).", {
            type: event.type,
            sessionId: session?.id,
            appointmentId,
            customerId,
          });
        }
        break;
      }

      case "checkout.session.async_payment_failed":
      case "checkout.session.expired": {
        const session = event.data.object;
        console.log("[stripe-webhook] Payment not completed.", {
          type: event.type,
          sessionId: session?.id,
          appointmentId: session?.metadata?.appointmentId,
        });
        break;
      }

      default:
        // Acknowledge unhandled event types.
        console.log(`[stripe-webhook] Unhandled event type: ${event.type}`);
    }

    return res.status(200).json({ received: true });
  } catch (err) {
    console.error("[stripe-webhook] Handler error:", err);
    // Return 500 so Stripe retries (we keep DB writes idempotent).
    return res.status(500).json({ ok: false, error: "Webhook handler failed." });
  }
}

export const stripeRouter = Router(); // legacy vendor premium (kept)
export const appointmentPaymentsRouter = Router(); // salon appointment payments

// -------- Appointment payments (customer) --------
appointmentPaymentsRouter.use(requireAuth, requireCustomer);

appointmentPaymentsRouter.post("/create-checkout-session", async (req, res) => {
  try {
    const appointmentIdRaw = String(req.body?.appointmentId || "").trim();

    // Temporary debug log (safe: does NOT print the secret)
    console.log("[payments:create-checkout-session] request", {
      hasStripeKey: STRIPE_KEY_PRESENT,
      stripeKeyFormatValid: STRIPE_KEY_VALID_FORMAT,
      appointmentId: appointmentIdRaw,
      userId: req.user?.id,
      origin: clientOrigin(),
    });

    if (!stripeClient) {
      const message = !STRIPE_KEY_PRESENT
        ? "Stripe is not configured. Set STRIPE_SECRET_KEY in .env."
        : !STRIPE_KEY_VALID_FORMAT
          ? "Stripe is not configured. STRIPE_SECRET_KEY must start with sk_test_ or sk_live_."
          : "Stripe is not configured. Set STRIPE_SECRET_KEY in .env.";
      console.error("[payments:create-checkout-session] Stripe unavailable:", { hasStripeKey: STRIPE_KEY_PRESENT, stripeKeyFormatValid: STRIPE_KEY_VALID_FORMAT });
      return res.status(500).json({ ok: false, error: message });
    }

    if (!appointmentIdRaw) {
      return res.status(400).json({ ok: false, error: "appointmentId is required." });
    }

    // Safe ObjectId validation (appointments are stored with Mongo ObjectId _id)
    if (!ObjectId.isValid(appointmentIdRaw)) {
      return res.status(400).json({ ok: false, error: "Invalid appointment id." });
    }

    const db = getDb();
    const appointment = await findAppointmentById(db, appointmentIdRaw);
    if (!appointment) {
      return res.status(404).json({ ok: false, error: "Appointment not found." });
    }

    const apptStatus = String(appointment.status || "").toLowerCase();
    const apptPaymentStatus = String(appointment.paymentStatus || "unpaid").toLowerCase();

    console.log("[payments:create-checkout-session] appointment", {
      appointmentId: String(appointment._id),
      ownerId: appointment.customerId,
      requesterId: req.user?.id,
      status: apptStatus,
      paymentStatus: apptPaymentStatus,
      price: appointment.price ?? appointment.servicePrice,
    });

    if (String(appointment.customerId) !== String(req.user.id)) {
      return res.status(403).json({ ok: false, error: "This appointment is not yours." });
    }
    if (apptStatus !== "confirmed") {
      return res.status(400).json({ ok: false, error: "Only confirmed appointments can be paid for." });
    }
    if (apptPaymentStatus === "paid") {
      return res.status(400).json({ ok: false, error: "This appointment is already paid." });
    }

    const stripe = getStripe();
    const origin = clientOrigin();
    const amount = Number(appointment.price ?? appointment.servicePrice);
    const amountCents = Math.round(amount * 100);
    if (!Number.isFinite(amountCents) || amountCents <= 0) {
      return res.status(400).json({ ok: false, error: "Invalid appointment price." });
    }

    const resolvedAppointmentId = String(appointment._id);
    const metadata = {
      appointmentId: resolvedAppointmentId,
      customerId: String(req.user.id),
      userId: String(req.user.id), // backward compat
      purpose: APPOINTMENT_PAYMENT_PURPOSE,
    };

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      customer_email: req.user.email || undefined,
      client_reference_id: String(req.user.id),
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: "usd",
            unit_amount: amountCents,
            product_data: {
              name: appointment.serviceName || "Salon Service",
              description: `Appointment on ${appointment.appointmentDate || "-"} at ${appointment.appointmentTime || appointment.timeSlot || "-"}`,
              ...(appointment.serviceImage && isValidUrl(appointment.serviceImage) ? { images: [appointment.serviceImage] } : {}),
            },
          },
        },
      ],
      metadata,
      payment_intent_data: {
        receipt_email: req.user.email || undefined,
        metadata,
      },
      success_url: `${origin}/dashboard/appointments?payment=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/dashboard/appointments?payment=cancel`,
    });

    if (!session?.url) {
      console.error("[payments:create-checkout-session] Stripe session created without URL", { sessionId: session?.id });
      return res.status(500).json({ ok: false, error: "Stripe checkout session did not return a URL." });
    }

    console.log("[payments:create-checkout-session] session created", {
      sessionId: session.id,
      appointmentId: resolvedAppointmentId,
    });

    return res.json({ ok: true, url: session.url, sessionId: session.id });
  } catch (error) {
    console.error("[payments:create-checkout-session] error:", error);
    const status = Number(error?.status || error?.statusCode) || 500;
    const message =
      status >= 500
        ? (error?.message || "Internal server error while creating checkout session.")
        : (error?.message || "Could not create checkout session.");
    return res.status(status).json({ ok: false, error: message });
  }
});

/**
 * Read-only verification helper.
 * DB payment status is finalized ONLY by the verified Stripe webhook. This
 * endpoint checks Stripe and returns the current DB state without writing.
 */
appointmentPaymentsRouter.post("/verify-payment", async (req, res) => {
  const sessionId = String(req.body?.sessionId || "").trim();
  if (!sessionId.startsWith("cs_")) throw httpError(400, "A valid Stripe Checkout session id is required.");

  const stripe = getStripe();
  let session;
  try {
    session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ["payment_intent"] });
  } catch {
    throw httpError(404, "Stripe Checkout session not found.");
  }

  if (session.metadata?.purpose !== APPOINTMENT_PAYMENT_PURPOSE) {
    throw httpError(400, "This payment is not for an appointment.");
  }
  const metaCustomerId = String(session.metadata?.customerId || session.metadata?.userId || "");
  if (metaCustomerId !== String(req.user.id) || (session.client_reference_id && String(session.client_reference_id) !== String(req.user.id))) {
    throw httpError(403, "This payment does not belong to your account.");
  }

  const appointmentId = String(session.metadata?.appointmentId || "");
  if (!appointmentId) throw httpError(400, "Invalid appointment reference.");

  // Webhook is the source of truth. Do not mutate DB state here.
  const db = getDb();
  const appointment = await findAppointmentById(db, appointmentId);
  if (!appointment) throw httpError(404, "Appointment not found.");
  if (String(appointment.customerId) !== String(req.user.id)) throw httpError(403, "This appointment is not yours.");

  const transaction = await db.collection("transactions").findOne({ stripeSessionId: session.id });

  res.json({
    ok: true,
    paid: String(appointment.paymentStatus || "").toLowerCase() === "paid",
    paymentStatus: appointment.paymentStatus || "unpaid",
    stripePaymentStatus: session.payment_status,
    message:
      session.payment_status === "paid"
        ? "Stripe payment verified. The webhook finalizes appointment payment status."
        : "Payment has not been completed.",
    appointment: serialize(appointment),
    transaction: transaction ? serialize(transaction) : null,
  });
});

appointmentPaymentsRouter.get("/my", async (req, res) => {
  const transactions = await getDb()
    .collection("transactions")
    .find({ $or: [{ customerId: req.user.id }, { userId: req.user.id }] })
    .sort({ createdAt: -1 })
    .toArray();
  res.json({ ok: true, transactions: serializeMany(transactions) });
});

// -------- Legacy vendor premium router (kept to avoid breaking existing imports) --------
stripeRouter.use(requireAuth, requireRole("vendor"));
stripeRouter.post("/create-checkout-session", async (req, res) => {
  res.status(410).json({ ok: false, error: "Vendor premium flow is not used in SalonBook." });
});
stripeRouter.post("/verify-payment", async (req, res) => {
  res.status(410).json({ ok: false, error: "Vendor premium flow is not used in SalonBook." });
});
stripeRouter.get("/payment-status", async (req, res) => {
  res.json({ ok: true, verified: false, status: "pending", payment: null });
});
stripeRouter.get("/payments", async (req, res) => {
  res.json({ ok: true, payments: [] });
});
