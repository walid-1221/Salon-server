import { Router } from "express";
import { ObjectId } from "mongodb";

import { getDb } from "../db.js";
import { requireAuth, requireCustomer } from "../middleware/auth.js";
import { httpError, isValidUrl, pagination, serialize, serializeMany, toObjectId } from "../utils/helpers.js";

export const appointmentsRouter = Router();
export const usersRouter = Router();

// ---------- Customer appointments ----------
appointmentsRouter.get("/my", requireAuth, requireCustomer, async (req, res) => {
  const db = getDb();
  const { page, limit, skip } = pagination(req.query);
  const filter = { customerId: req.user.id };

  const [appointments, total] = await Promise.all([
    db.collection("appointments").find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
    db.collection("appointments").countDocuments(filter),
  ]);

  res.json({
    ok: true,
    appointments: serializeMany(appointments),
    total,
    page,
    pages: Math.max(1, Math.ceil(total / limit)),
  });
});

appointmentsRouter.get("/stats/my", requireAuth, requireCustomer, async (req, res) => {
  const db = getDb();
  const filter = { customerId: req.user.id };
  const [total, pending, confirmed, cancelled] = await Promise.all([
    db.collection("appointments").countDocuments(filter),
    db.collection("appointments").countDocuments({ ...filter, status: "pending" }),
    db.collection("appointments").countDocuments({ ...filter, status: "confirmed" }),
    db.collection("appointments").countDocuments({ ...filter, status: "cancelled" }),
  ]);

  res.json({ ok: true, stats: { total, pending, confirmed, cancelled } });
});

const TIME_SLOTS = [
  "09:00 AM",
  "10:00 AM",
  "11:00 AM",
  "12:00 PM",
  "02:00 PM",
  "03:00 PM",
  "04:00 PM",
  "05:00 PM",
];
const TIME_SLOT_SET = new Set(TIME_SLOTS);

function isValidDateString(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(new Date(`${value}T00:00:00`).getTime());
}

function todayDateString() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

async function findServiceById(db, rawId) {
  const id = String(rawId || "").trim();
  if (!id) return null;

  const queries = [];
  if (ObjectId.isValid(id)) {
    try {
      queries.push({ _id: new ObjectId(id) });
    } catch {
      // Ignore invalid ObjectId construction.
    }
  }
  queries.push({ _id: id });
  queries.push({ id });

  for (const query of queries) {
    const service = await db.collection("services").findOne(query);
    if (service) return service;
  }
  return null;
}

function isServiceInactive(service) {
  // Missing status means active; only explicit inactive flags block booking.
  if (service?.status === "inactive" || service?.status === "disabled") return true;
  if (service?.isActive === false || service?.active === false) return true;
  return false;
}

appointmentsRouter.post("/", requireAuth, requireCustomer, async (req, res) => {
  const db = getDb();
  const body = req.body ?? {};

  const serviceId = String(body.serviceId ?? "").trim();
  const appointmentDate = String(body.appointmentDate ?? "").trim();
  const timeSlot = String(body.timeSlot ?? body.appointmentTime ?? "").trim();
  const message = String(body.message ?? "").trim();

  if (!serviceId) throw httpError(400, "Service is required. Please provide a valid serviceId.");
  if (!appointmentDate || !isValidDateString(appointmentDate)) {
    throw httpError(400, "A valid appointment date is required (YYYY-MM-DD).");
  }
  if (appointmentDate < todayDateString()) {
    throw httpError(400, "Appointment date must be today or a future date.");
  }
  if (!timeSlot) throw httpError(400, "A time slot is required.");
  if (!TIME_SLOT_SET.has(timeSlot)) throw httpError(400, "Invalid time slot. Please select a valid slot.");
  if (message.length > 300) throw httpError(400, "Message must be 300 characters or less.");

  const service = await findServiceById(db, serviceId);
  if (!service) throw httpError(404, "Service not found.");
  if (isServiceInactive(service)) throw httpError(400, "Service is inactive.");

  const customerId = String(req.user.id);

  // Prevent duplicate active appointments for the same customer/date/time slot.
  const duplicate = await db.collection("appointments").findOne({
    customerId,
    appointmentDate,
    $or: [{ timeSlot }, { appointmentTime: timeSlot }],
    status: { $in: ["pending", "confirmed"] },
  });
  if (duplicate) {
    throw httpError(409, "You already have an active appointment for this date and time slot.");
  }

  const now = new Date();
  const doc = {
    serviceId: String(service._id),
    customerId,
    customerName: req.user.name || "",
    customerEmail: req.user.email || "",
    appointmentDate,
    timeSlot,
    appointmentTime: timeSlot, // compatibility with existing UI labels
    message,
    serviceName: service.serviceName || service.title || service.name || "Service",
    serviceImage: service.image || "",
    category: service.category || "",
    price: Number(service.price) || 0,
    servicePrice: Number(service.price) || 0,
    duration: Number(service.duration) || 0,
    paymentStatus: "unpaid",
    status: "pending",
    createdAt: now,
    updatedAt: now,
  };

  const result = await db.collection("appointments").insertOne(doc);
  res.status(201).json({
    ok: true,
    appointment: serialize({ _id: result.insertedId, ...doc }),
  });
});

appointmentsRouter.patch("/:id/cancel", requireAuth, requireCustomer, async (req, res) => {
  const _id = toObjectId(req.params.id);
  if (!_id) throw httpError(400, "Invalid appointment id.");

  const db = getDb();
  const appt = await db.collection("appointments").findOne({ _id });
  if (!appt) throw httpError(404, "Appointment not found.");
  if (appt.customerId !== req.user.id) throw httpError(403, "You cannot cancel this appointment.");
  if (appt.status !== "pending") throw httpError(400, "Only pending appointments can be cancelled.");

  await db.collection("appointments").updateOne(
    { _id },
    { $set: { status: "cancelled", updatedAt: new Date() } }
  );

  res.json({ ok: true, status: "cancelled" });
});

// ---------- Profile ----------
usersRouter.get("/me", requireAuth, async (req, res) => {
  const db = getDb();
  const _id = toObjectId(req.user.id);
  const user = _id
    ? await db.collection("users").findOne(
        { _id },
        { projection: { _id: 1, name: 1, email: 1, image: 1, role: 1, isBlocked: 1, phone: 1, createdAt: 1 } }
      )
    : null;

  const payload = user
    ? serialize(user)
    : {
        id: req.user.id,
        name: req.user.name,
        email: req.user.email,
        image: req.user.image,
        role: req.user.role || "customer",
        isBlocked: !!req.user.isBlocked,
        phone: req.user.phone || "",
      };

  res.json({ ok: true, user: payload });
});

usersRouter.put("/profile", requireAuth, async (req, res) => {
  const db = getDb();
  const _id = toObjectId(req.user.id);
  if (!_id) throw httpError(400, "Invalid user.");

  const { name, phone, image } = req.body ?? {};
  const updates = { updatedAt: new Date() };

  if (name !== undefined) {
    const trimmed = String(name).trim();
    if (!trimmed) throw httpError(400, "Name is required.");
    if (trimmed.length > 80) throw httpError(400, "Name is too long.");
    updates.name = trimmed;
  }
  if (phone !== undefined) {
    const value = String(phone).trim();
    if (value.length > 30) throw httpError(400, "Phone number is too long.");
    updates.phone = value;
  }
  if (image !== undefined) {
    const value = String(image).trim();
    if (value && !isValidUrl(value)) throw httpError(400, "Image must be a valid URL.");
    updates.image = value;
  }

  // Never allow privilege escalation through profile updates.
  for (const key of ["role", "isBlocked", "premium", "premiumActivatedAt", "premiumPaymentId"]) {
    delete updates[key];
  }

  await db.collection("users").updateOne({ _id }, { $set: updates });
  const user = await db.collection("users").findOne(
    { _id },
    { projection: { _id: 1, name: 1, email: 1, image: 1, role: 1, isBlocked: 1, phone: 1, createdAt: 1 } }
  );

  res.json({ ok: true, user: serialize(user) });
});
