import { Router } from "express";
import { ObjectId } from "mongodb";
import multer from "multer";

import { getDb } from "../db.js";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { escapeRegex, httpError, pagination, serialize, serializeMany, toObjectId } from "../utils/helpers.js";

const USER_PROJECTION = {
  _id: 1,
  name: 1,
  email: 1,
  image: 1,
  role: 1,
  isBlocked: 1,
  phone: 1,
  premium: 1,
  emailVerified: 1,
  createdAt: 1,
  updatedAt: 1,
};

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter(req, file, cb) {
    if (!file.mimetype?.startsWith("image/")) {
      return cb(httpError(400, "Only image files are allowed."));
    }
    cb(null, true);
  },
});

async function uploadToImgbb(file) {
  const apiKey = process.env.IMGBB_API_KEY;
  if (!apiKey) throw httpError(503, "Image upload is not configured (IMGBB_API_KEY missing).");

  const form = new FormData();
  form.append("image", file.buffer.toString("base64"));
  form.append("name", `salonbook-${Date.now()}`);

  const response = await fetch(`https://api.imgbb.com/1/upload?key=${encodeURIComponent(apiKey)}`, {
    method: "POST",
    body: form,
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload?.success || !payload?.data) {
    throw httpError(502, payload?.error?.message || "Image upload failed.");
  }
  return payload.data.display_url || payload.data.url;
}

export const adminUsersRouter = Router();
export const adminStatsRouter = Router();
export const adminServicesRouter = Router();
export const adminAppointmentsRouter = Router();
export const adminTransactionsRouter = Router();

adminUsersRouter.use(requireAuth, requireRole("admin"));
adminStatsRouter.use(requireAuth, requireRole("admin"));
adminServicesRouter.use(requireAuth, requireRole("admin"));
adminAppointmentsRouter.use(requireAuth, requireRole("admin"));
adminTransactionsRouter.use(requireAuth, requireRole("admin"));

function userFilter(query) {
  const filter = { role: { $ne: "admin" } };
  if (query.role === "customer") filter.role = "customer";
  if (query.search?.trim()) {
    const regex = { $regex: escapeRegex(query.search.trim()), $options: "i" };
    filter.$or = [{ name: regex }, { email: regex }];
  }
  return filter;
}

/**
 * Services are stored in the `services` collection with this canonical shape:
 * serviceName, category, description, price, duration (number of minutes),
 * image (ImgBB URL from a file upload), status, createdAt, updatedAt.
 * Image URLs are never accepted from request bodies.
 */
function parseServiceInput(body, { partial = false } = {}) {
  const data = {};
  const has = (key) => Object.prototype.hasOwnProperty.call(body || {}, key);

  if (!partial || has("serviceName")) {
    const serviceName = String(body?.serviceName || "").trim();
    if (!serviceName) throw httpError(400, "Service name is required.");
    data.serviceName = serviceName;
  }
  if (!partial || has("category")) {
    const category = String(body?.category || "").trim();
    if (!category) throw httpError(400, "Category is required.");
    data.category = category;
  }
  if (!partial || has("description")) {
    const description = String(body?.description || "").trim();
    if (!description) throw httpError(400, "Description is required.");
    data.description = description;
  }
  if (!partial || has("price")) {
    const price = Number(body?.price);
    if (!Number.isFinite(price) || price <= 0) throw httpError(400, "Price must be greater than 0.");
    data.price = Math.round(price * 100) / 100;
  }
  if (!partial || has("duration")) {
    const duration = Number(body?.duration);
    if (!Number.isFinite(duration) || !Number.isInteger(duration) || duration <= 0) {
      throw httpError(400, "Duration must be a positive whole number of minutes.");
    }
    data.duration = duration;
  }
  if (has("status") || !partial) {
    const status = String(body?.status || "active").trim().toLowerCase();
    if (!["active", "inactive"].includes(status)) throw httpError(400, "Status must be active or inactive.");
    data.status = status;
  }

  return data;
}

// --- Stats ---
adminStatsRouter.get("/stats", async (req, res) => {
  const db = getDb();
  const [totalCustomers, totalActiveServices, totalAppointments, pendingAppointments, confirmedAppointments, paidAgg] =
    await Promise.all([
      db.collection("users").countDocuments({ role: { $ne: "admin" } }),
      db.collection("services").countDocuments({ status: "active" }),
      db.collection("appointments").countDocuments({}),
      db.collection("appointments").countDocuments({ status: "pending" }),
      db.collection("appointments").countDocuments({ status: "confirmed" }),
      db
        .collection("transactions")
        .aggregate([
          { $match: { status: "paid" } },
          { $group: { _id: null, count: { $sum: 1 }, total: { $sum: "$amount" } } },
        ])
        .next(),
    ]);

  res.json({
    ok: true,
    stats: {
      totalCustomers,
      totalActiveServices,
      totalAppointments,
      pendingAppointments,
      confirmedAppointments,
      totalSuccessfulPayments: paidAgg?.count || 0,
      totalRevenue: paidAgg?.total || 0,
    },
  });
});

// --- Services ---
adminServicesRouter.get("/", async (req, res) => {
  const services = await getDb().collection("services").find({}).sort({ createdAt: -1 }).toArray();
  res.json({ ok: true, services: serializeMany(services) });
});

// Accepts multipart/form-data with an image file only; server uploads it to ImgBB.
adminServicesRouter.post("/", upload.single("image"), async (req, res) => {
  if (!req.file) throw httpError(400, "Service image file is required.");
  if (!req.file.mimetype?.startsWith("image/")) throw httpError(400, "Only image files are allowed.");
  if (req.file.size > 5 * 1024 * 1024) {
    throw httpError(400, "Image is too large. Maximum size is 5 MB.");
  }

  const body = { ...(req.body || {}), image: await uploadToImgbb(req.file) };
  const data = parseServiceInput(body);
  const now = new Date();
  const doc = { ...data, createdAt: now, updatedAt: now };
  const result = await getDb().collection("services").insertOne(doc);

  res.status(201).json({ ok: true, service: serialize({ _id: result.insertedId, ...doc }) });
});

adminServicesRouter.get("/:id", async (req, res) => {
  const _id = toObjectId(req.params.id);
  if (!_id) throw httpError(400, "Invalid service id.");
  const service = await getDb().collection("services").findOne({ _id });
  if (!service) throw httpError(404, "Service not found.");
  res.json({ ok: true, service: serialize(service) });
});

adminServicesRouter.put("/:id", upload.single("image"), async (req, res) => {
  const _id = toObjectId(req.params.id);
  if (!_id) throw httpError(400, "Invalid service id.");

  const body = { ...(req.body || {}) };
  if (req.file) {
    if (!req.file.mimetype?.startsWith("image/")) throw httpError(400, "Only image files are allowed.");
    if (req.file.size > 5 * 1024 * 1024) {
      throw httpError(400, "Image is too large. Maximum size is 5 MB.");
    }
    body.image = await uploadToImgbb(req.file);
  } else {
    // No image URL text input is accepted; the stored image is preserved.
    delete body.image;
  }

  const data = parseServiceInput(body, { partial: true });
  if (Object.keys(data).length === 0) throw httpError(400, "No fields to update.");
  data.updatedAt = new Date();

  const service = await getDb().collection("services").findOneAndUpdate(
    { _id },
    { $set: data },
    { returnDocument: "after" }
  );
  if (!service) throw httpError(404, "Service not found.");
  res.json({ ok: true, service: serialize(service) });
});

adminServicesRouter.patch("/:id/status", async (req, res) => {
  const _id = toObjectId(req.params.id);
  if (!_id) throw httpError(400, "Invalid service id.");

  const db = getDb();
  const existing = await db.collection("services").findOne({ _id });
  if (!existing) throw httpError(404, "Service not found.");
  const nextStatus = existing.status === "inactive" ? "active" : "inactive";
  await db.collection("services").updateOne(
    { _id },
    { $set: { status: nextStatus, updatedAt: new Date() } }
  );
  res.json({ ok: true, status: nextStatus });
});

adminServicesRouter.delete("/:id", async (req, res) => {
  const _id = toObjectId(req.params.id);
  if (!_id) throw httpError(400, "Invalid service id.");
  const result = await getDb().collection("services").deleteOne({ _id });
  if (result.deletedCount === 0) throw httpError(404, "Service not found.");
  res.json({ ok: true, message: "Service deleted." });
});

// --- Appointments (admin) ---
adminAppointmentsRouter.get("/", async (req, res) => {
  const db = getDb();
  const { page, limit, skip } = pagination(req.query);
  const filter = {};
  if (req.query.status) filter.status = String(req.query.status).trim().toLowerCase();

  const [appointments, total] = await Promise.all([
    db.collection("appointments").find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
    db.collection("appointments").countDocuments(filter),
  ]);

  const normalized = serializeMany(appointments).map((a) => {
    const id = String(a._id || a.id || "").trim();
    return { ...a, _id: id, id };
  });

  res.json({
    ok: true,
    appointments: normalized,
    total,
    page,
    pages: Math.max(1, Math.ceil(total / limit)),
  });
});

adminAppointmentsRouter.patch("/:id/status", async (req, res) => {
  const rawId = String(req.params.id || "").trim();
  if (!rawId || !ObjectId.isValid(rawId)) throw httpError(400, "Invalid appointment id.");
  const _id = new ObjectId(rawId);

  const nextStatus = String(req.body?.status || "").trim().toLowerCase();
  if (!["confirmed", "cancelled"].includes(nextStatus)) {
    throw httpError(400, "Status must be confirmed or cancelled.");
  }

  const db = getDb();
  const appt = await db.collection("appointments").findOne({ _id });
  if (!appt) throw httpError(404, "Appointment not found.");

  const current = String(appt.status || "pending").toLowerCase();
  if (nextStatus === "confirmed" && current !== "pending") {
    throw httpError(400, "Only pending appointments can be confirmed.");
  }
  if (nextStatus === "cancelled" && !["pending", "confirmed"].includes(current)) {
    throw httpError(400, "Only pending or confirmed appointments can be cancelled.");
  }

  await db.collection("appointments").updateOne(
    { _id },
    { $set: { status: nextStatus, updatedAt: new Date() } }
  );

  const updated = await db.collection("appointments").findOne({ _id });
  res.json({
    ok: true,
    status: nextStatus,
    appointment: updated ? serialize(updated) : null,
  });
});

// --- Users (admin) ---
adminUsersRouter.get("/users", async (req, res) => {
  const db = getDb();
  const { page, limit, skip } = pagination(req.query);
  const filter = userFilter(req.query);

  const [users, total] = await Promise.all([
    db
      .collection("users")
      .find(filter, { projection: USER_PROJECTION })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .toArray(),
    db.collection("users").countDocuments(filter),
  ]);

  res.json({
    ok: true,
    users: serializeMany(users),
    total,
    page,
    pages: Math.max(1, Math.ceil(total / limit)),
    limit,
  });
});

adminUsersRouter.get("/users/:id", async (req, res) => {
  const _id = toObjectId(req.params.id);
  if (!_id) throw httpError(400, "Invalid user id.");
  const user = await getDb().collection("users").findOne({ _id }, { projection: USER_PROJECTION });
  if (!user) throw httpError(404, "User not found.");
  res.json({ ok: true, user: serialize(user) });
});

adminUsersRouter.patch("/users/:id/block", async (req, res) => {
  const _id = toObjectId(req.params.id);
  if (!_id) throw httpError(400, "Invalid user id.");
  const db = getDb();
  const target = await db.collection("users").findOne({ _id });
  if (!target) throw httpError(404, "User not found.");
  if (target.role === "admin") throw httpError(403, "Admin accounts cannot be blocked.");

  const nextBlocked = !(target.isBlocked === true);
  await db.collection("users").updateOne(
    { _id },
    { $set: { isBlocked: nextBlocked, updatedAt: new Date() } }
  );
  res.json({ ok: true, isBlocked: nextBlocked });
});

// --- Transactions (admin) ---
adminTransactionsRouter.get("/", async (req, res) => {
  const db = getDb();
  const { page, limit, skip } = pagination(req.query);
  const filter = {};
  if (req.query.status) filter.status = String(req.query.status);

  const [transactions, total] = await Promise.all([
    db.collection("transactions").find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
    db.collection("transactions").countDocuments(filter),
  ]);

  res.json({
    ok: true,
    transactions: serializeMany(transactions),
    total,
    page,
    pages: Math.max(1, Math.ceil(total / limit)),
  });
});
