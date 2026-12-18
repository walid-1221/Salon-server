import { Router } from "express";
import { ObjectId } from "mongodb";

import { getDb } from "../db.js";
import { httpError, serialize } from "../utils/helpers.js";

export const publicServicesRouter = Router();

function isInactiveService(service) {
  if (service?.status === "inactive" || service?.status === "disabled") return true;
  if (service?.isActive === false || service?.active === false) return true;
  return false;
}

function toService(doc) {
  const id = String(doc._id ?? doc.id ?? "");
  return {
    ...serialize({ ...doc, _id: doc._id ?? id }),
    id,
    _id: id,
    serviceName: String(doc.serviceName || doc.title || doc.name || "Service").trim() || "Service",
    category: doc.category || "General",
    description: doc.description || "",
    image: doc.image || "",
    price: Number(doc.price) || 0,
    duration: Number(doc.duration) || 0,
    status: isInactiveService(doc) ? "inactive" : "active",
  };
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
    const doc = await db.collection("services").findOne(query);
    if (doc) return doc;
  }
  return null;
}

// Public: list active services
publicServicesRouter.get("/", async (req, res) => {
  const docs = await getDb()
    .collection("services")
    .find({
      $or: [
        { status: "active" },
        { status: { $exists: false } },
        { status: null },
        { status: "" },
      ],
    })
    .sort({ createdAt: -1 })
    .toArray();

  const services = docs.filter((doc) => !isInactiveService(doc)).map(toService);
  res.json({ ok: true, services, count: services.length });
});

// Public: service details by id (used by /services/[id])
publicServicesRouter.get("/:id", async (req, res) => {
  const rawId = String(req.params.id || "").trim();
  if (!rawId) throw httpError(400, "Invalid service id.");

  const service = await findServiceById(getDb(), rawId);
  if (!service || isInactiveService(service)) throw httpError(404, "Service not found.");

  res.json({ ok: true, service: toService(service) });
});
