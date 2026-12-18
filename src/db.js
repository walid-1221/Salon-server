import "dotenv/config";
import { MongoClient } from "mongodb";

/**
 * One MongoClient for the whole Express process. The same client and db are
 * shared with Better Auth so authentication and API traffic reuse one pool
 * instead of opening/closing a client per request.
 */
let client;
let db;
let connecting;

const dbName = () => process.env.MONGODB_DB || "salonbook";

function parseDurationMinutes(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.round(value);
  }
  const text = String(value ?? "").trim();
  if (!text) return 60;
  const match = text.match(/(\d+(?:\.\d+)?)/);
  if (!match) return 60;
  const minutes = Number(match[1]);
  return Number.isFinite(minutes) && minutes > 0 ? Math.round(minutes) : 60;
}

async function migrateLegacyServices(database) {
  const collections = await database.listCollections({}, { nameOnly: true }).toArray();
  const hasLegacy = collections.some((c) => c.name === "bookingPackages");
  if (!hasLegacy) return;

  const legacy = await database.collection("bookingPackages").find({}).toArray();
  if (legacy.length === 0) return;

  const existing = await database
    .collection("services")
    .find({}, { projection: { legacyId: 1 } })
    .toArray();
  const existingLegacyIds = new Set(
    existing.map((d) => (d.legacyId ? String(d.legacyId) : "")).filter(Boolean)
  );

  const now = new Date();
  const docs = legacy
    .filter((doc) => !existingLegacyIds.has(String(doc._id)))
    .map((doc) => {
      const serviceName = String(doc.serviceName || doc.title || doc.name || "Service").trim() || "Service";
      const rawStatus = String(doc.status || "").trim().toLowerCase();
      const inactive =
        rawStatus === "inactive" || rawStatus === "disabled" || doc.isActive === false || doc.active === false;
      return {
        serviceName,
        category: String(doc.category || "General").trim() || "General",
        description: String(doc.description || "").trim(),
        price: Number.isFinite(Number(doc.price)) && Number(doc.price) > 0 ? Math.round(Number(doc.price) * 100) / 100 : 0,
        duration: parseDurationMinutes(doc.duration ?? doc.durationMinutes),
        image: String(doc.image || "").trim(),
        status: inactive ? "inactive" : "active",
        createdAt: doc.createdAt instanceof Date ? doc.createdAt : now,
        updatedAt: now,
        legacyId: doc._id,
      };
    });

  if (docs.length === 0) return;

  await database.collection("services").insertMany(docs, { ordered: false });
  console.log(`[db] Migrated ${docs.length} legacy bookingPackages to services.`);
}

async function ensureIndexes(database) {
  // Only the four SalonBook business collections are indexed here.
  // Better Auth manages its own users/sessions/accounts/verification indexes.
  await Promise.all([
    // Better Auth manages the unique email index on `users`; only role/block
    // lookups are indexed here.
    database
      .collection("users")
      .createIndex({ role: 1, isBlocked: 1 }, { name: "user_role_block_idx" }),
    database
      .collection("services")
      .createIndex({ status: 1, category: 1, createdAt: -1 }, { name: "service_public_idx" }),
    database
      .collection("services")
      .createIndex({ serviceName: 1 }, { name: "service_name_idx" }),
    database
      .collection("appointments")
      .createIndex({ customerId: 1, createdAt: -1 }, { name: "appointment_customer_idx" }),
    database
      .collection("appointments")
      .createIndex(
        { customerId: 1, appointmentDate: 1, timeSlot: 1 },
        { name: "appointment_slot_idx" }
      ),
    database
      .collection("appointments")
      .createIndex({ status: 1, appointmentDate: 1 }, { name: "appointment_status_idx" }),
    database
      .collection("transactions")
      .createIndex({ stripeSessionId: 1 }, { unique: true, name: "transaction_session_uidx" }),
    database
      .collection("transactions")
      .createIndex({ customerId: 1, createdAt: -1 }, { name: "transaction_customer_idx" }),
  ]);

  await migrateLegacyServices(database);
}

export function getMongoUri() {
  const uri = process.env.MONGODB_URI?.trim();
  if (!uri) {
    throw new Error("MONGODB_URI is not set.");
  }
  return uri;
}

export async function connectDb() {
  if (db) return db;
  if (!connecting) {
    connecting = (async () => {
      const nextClient = new MongoClient(getMongoUri(), {
        maxPoolSize: 20,
        serverSelectionTimeoutMS: 10000,
      });
      await nextClient.connect();
      const nextDb = nextClient.db(dbName());
      await nextDb.command({ ping: 1 });
      await ensureIndexes(nextDb);
      client = nextClient;
      db = nextDb;
      return db;
    })().catch((error) => {
      connecting = undefined;
      throw error;
    });
  }
  return connecting;
}

export function getClient() {
  if (!client) throw new Error("MongoDB client is not connected yet.");
  return client;
}

export function getDb() {
  if (!db) throw new Error("MongoDB is not connected yet.");
  return db;
}

export async function closeDb() {
  if (client) await client.close();
  client = undefined;
  db = undefined;
  connecting = undefined;
}
