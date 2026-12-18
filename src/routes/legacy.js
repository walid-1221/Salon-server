import { Router } from "express";

import { getDb } from "../db.js";

/**
 * Compatibility router. Legacy package/booking endpoints are intentionally
 * retired: SalonBook uses `services` and `appointments` only.
 */
export const legacyRouter = Router();

legacyRouter.all("/booking-packages", (req, res) => {
  res.status(410).json({
    ok: false,
    error: "Legacy packages are retired. Use /services and /admin/services instead.",
  });
});

legacyRouter.all("/bookings", (req, res) => {
  res.status(410).json({
    ok: false,
    error: "Legacy bookings are retired. Use /appointments instead.",
  });
});

legacyRouter.get("/reviews", async (req, res) => {
  const reviews = await getDb()
    .collection("reviews")
    .find({})
    .sort({ createdAt: -1 })
    .toArray();

  res.json({ ok: true, count: reviews.length, reviews });
});

legacyRouter.post("/reviews", async (req, res) => {
  const { name, country, text, rating } = req.body ?? {};

  if (!name || !text || !rating) {
    return res.status(400).json({ ok: false, error: "name, text, and rating are required." });
  }

  const result = await getDb().collection("reviews").insertOne({
    name: String(name).trim(),
    country: String(country || "Unknown").trim(),
    text: String(text).trim(),
    rating: Number(rating),
    createdAt: new Date(),
  });

  res.status(201).json({ ok: true, message: "Review added successfully", id: result.insertedId });
});
