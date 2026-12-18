import { Router } from "express";
import multer from "multer";

import { httpError } from "../utils/helpers.js";

const MAX_BYTES = 5 * 1024 * 1024;
const WINDOW_MS = 10 * 60 * 1000;
const MAX_UPLOADS = 10;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES, files: 1 },
  fileFilter(req, file, callback) {
    if (!file.mimetype?.startsWith("image/")) {
      callback(httpError(400, "Only image files are allowed."));
      return;
    }
    callback(null, true);
  },
});

const hits = new Map();

function rateLimit(req, res, next) {
  const ip = req.ip || req.socket?.remoteAddress || "unknown";
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((time) => now - time < WINDOW_MS);
  if (recent.length >= MAX_UPLOADS) {
    return res.status(429).json({ ok: false, error: "Too many uploads. Try again later." });
  }
  recent.push(now);
  hits.set(ip, recent);
  next();
}

export const uploadsRouter = Router();

uploadsRouter.post("/image", rateLimit, upload.single("image"), async (req, res) => {
  if (!req.file) throw httpError(400, "No image file was uploaded.");

  const apiKey = process.env.IMGBB_API_KEY;
  if (!apiKey) {
    throw httpError(503, "Image upload is not configured. Set IMGBB_API_KEY on the server.");
  }

  const form = new FormData();
  form.append("image", req.file.buffer.toString("base64"));
  form.append("name", `salonbook-${Date.now()}`);

  let response;
  try {
    response = await fetch(`https://api.imgbb.com/1/upload?key=${encodeURIComponent(apiKey)}`, {
      method: "POST",
      body: form,
    });
  } catch {
    throw httpError(502, "Could not reach the image host. Please try again.");
  }

  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload?.success || !payload?.data) {
    const message =
      payload?.error?.message || "The image host rejected this upload. Please try another image.";
    throw httpError(502, message);
  }

  res.status(201).json({
    ok: true,
    url: payload.data.display_url || payload.data.url,
    deleteUrl: payload.data.delete_url || null,
  });
});
