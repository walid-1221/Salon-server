# SalonBook Server

Express API for SalonBook. It owns authentication, services, appointments, payments, image uploads, and role/authorization checks. MongoDB uses four main business collections: `users`, `services`, `appointments`, and `transactions`.

## Features

- Better Auth email/password and Google OAuth with `users` collection
- Server-enforced password rule: at least 6 characters with uppercase and lowercase letters
- Customer-only appointment creation with active-service, date, time-slot, and duplicate checks
- Customer cancellation of own pending appointments
- Admin confirmation of pending appointments and cancellation of pending or confirmed appointments
- Owner-only Stripe checkout for confirmed, unpaid appointments
- Verified Stripe webhook as the only source of paid status, with idempotent transaction upserts
- File-only image uploads to ImgBB via multer memory storage (5 MB limit)
- CORS for the configured client origin and role/blocked checks on protected routes

## Stack

- Node.js and Express 5
- MongoDB native driver
- Better Auth with MongoDB adapter
- Stripe
- ImgBB
- multer

## Install

```bash
npm install
```

## Environment

Create `.env` from `.env.example` and set these variable names:

- `MONGODB_URI`
- `MONGODB_DB`
- `BETTER_AUTH_URL`
- `BETTER_AUTH_SECRET`
- `CLIENT_ORIGIN`
- `STRIPE_SECRET_KEY`
- `STRIPE_WEBHOOK_SECRET`
- `IMGBB_API_KEY`

Optional integration variables: `PORT`, `APP_NAME`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `STRIPE_PRICE_ID`.

## Run locally

```bash
npm run dev
```

The API listens on http://localhost:8000 by default.

For Stripe webhooks during development, forward events to:

```text
http://localhost:8000/payments/webhook
```

## Verification

```bash
node --check index.js
node --check src/auth.js
node --check src/db.js
node --check src/middleware/auth.js
node --check src/routes/admin.js
node --check src/routes/dashboard.js
node --check src/routes/payments.js
node --check src/routes/publicServices.js
node --check src/routes/legacy.js
node --check src/routes/uploads.js
```

## Links

- Live demo: `[add live frontend link here]`
- Client repository: `[add client repository link here]`
- Server repository: `[add server repository link here]`
