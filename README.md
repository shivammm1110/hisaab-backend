# Hisaab Backend API

REST API backend for **Hisaab** built with **Node.js**, **Express 5**, **TypeScript**, **MongoDB Node.js Driver**, **Better Auth**, and **Zod**.

## Architecture

The codebase enforces strict separation of concerns:

```text
Express Router (src/routes/)
  -> Service Layer (src/server/services/)
  -> Repository Layer (src/server/repositories/)
  -> MongoDB (src/server/db/)
```

- **`src/app.ts` / `src/server.ts`**: Express app factory (security headers, CORS/Origin enforcement, Better Auth mounting, `/api/v1` router, JSON error handling) and standalone server entrypoint with graceful shutdown.
- **`src/domain/`**: Pure domain utilities (integer-paise money math, split calculators, greedy settlement plan, group balance calculations, CSV helpers, phone normalization, report builders).
- **`src/validation/`**: Strict Zod schemas for API inputs and query parameters.
- **`src/server/auth/`**: Better Auth (`better-auth/node`) configured with MongoDB adapter and email OTP verification.
- **`src/server/db/`**: Shared `MongoClient`, collection helpers, replica-set financial transactions (`withFinancialTransaction`), indexes, `$jsonSchema` validators, and system category seeding.

## Key Design Guarantees

- All monetary amounts are stored and calculated in **integer paise** (no floating-point drift).
- Multi-record financial writes run inside **MongoDB replica-set transactions**.
- Financial writes support **`Idempotency-Key`** replay protection and optimistic concurrency checks (`version`).
- Private personal transactions are scoped strictly to the authenticated user; group endpoints verify active membership.

## Prerequisites

- **Node.js `>= 22.0.0`** (uses built-in `process.loadEnvFile`)
- **MongoDB** (MongoDB Atlas or a local MongoDB replica set, required for transactions)

## Setup

1. Install dependencies:

   ```bash
   npm install
   ```

2. Create your local environment file from the example:

   ```bash
   cp .env.example .env.local
   ```

   Update `MONGODB_URI`, `BETTER_AUTH_SECRET`, and (if deploying) `BETTER_AUTH_URL` / `APP_ORIGIN` inside `.env.local`. Never commit `.env` or `.env.local`.

3. Initialize MongoDB indexes, validators, and default categories:

   ```bash
   npm run db:seed
   ```

4. Start the development server:

   ```bash
   npm run dev
   ```

   The API listens on `http://0.0.0.0:3000` by default.

## Scripts

| Command | Description |
| --- | --- |
| `npm run dev` | Start Express TypeScript dev server in watch mode (`tsx watch src/server.ts`) |
| `npm run build` | Compile TypeScript to `dist/` and resolve `@/*` path aliases (`tsc` + `tsc-alias`) |
| `npm start` | Run the compiled production server (`node dist/server.js`) |
| `npm run typecheck` | Run strict TypeScript typechecking (`tsc --noEmit`) |
| `npm run lint` | Run ESLint across the repository |
| `npm test` | Run unit and Express + MongoDB replica-set integration tests via Vitest |
| `npm run db:indexes` | Create or verify MongoDB indexes |
| `npm run db:validators` | Apply MongoDB `$jsonSchema` collection validators |
| `npm run db:seed` | Run indexes, validators, and seed default system categories |

## API Endpoints

- **Auth (`/api/auth/*`)**: Handled via Better Auth (`sign-up/email`, `sign-in/email`, `sign-out`, `get-session`, email OTP verification & password reset)
- **Health**: `GET /api/v1/health`
- **Profile & Sessions**: `GET/PATCH /api/v1/me`, `GET/DELETE /api/v1/me/sessions`, `POST /api/v1/me/delete`, `GET /api/v1/users/search`
- **Categories & Personal Transactions**: `/api/v1/categories`, `/api/v1/personal/transactions` (+ `/summary`, `/:id`, `/:id/restore`)
- **Groups, Splits, Settlements & Invites**: `/api/v1/groups`, `/api/v1/groups/:groupId/*` (`members`, `expenses`, `settlements`, `balances`, `activity`, `invites`, `reminders`, `archive`, `leave`, `transfer-ownership`), `/api/v1/invites/:token`
- **Notifications**: `/api/v1/notifications`, `/api/v1/notifications/read-all`, `/api/v1/notifications/:notificationId/read`
- **Reports & Exports**: `/api/v1/reports/*` (`dashboard`, `personal`, `groups/:groupId`), `/api/v1/exports/*` (`personal.csv`, `groups/:groupId/csv`, `account.json`)
