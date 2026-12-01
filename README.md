# Chronos

> Privacy-first engagement and identity intelligence layer for online classrooms.

Chronos performs computer-vision inference on the client side and stores only embeddings and engagement analytics — never raw video frames.

---

## Branches

| Branch | Purpose |
|--------|---------|
| `main` | Stable baseline — last known-good snapshot |
| `dev`  | Active development — audited, hardened, and feature-complete |

Open pull requests against `main` from `dev` when a milestone is ready for release.

---

## Tech stack

| Layer | Technology |
|-------|-----------|
| Frontend | React 18, Vite, TypeScript, TailwindCSS |
| CV / ML | TensorFlow.js, MediaPipe, face-api.js |
| Backend | FastAPI, WebSockets, Uvicorn |
| Database / Auth | Supabase (PostgreSQL + Auth) |
| Video | 100ms WebRTC |
| PDF export | jsPDF |
| Charts | Recharts |
| Animation | Motion |
| Testing | Vitest, Testing Library, pytest |

---

## Repository layout

```
Chronos/
├── main/
│   └── app/
│       ├── backend/          # FastAPI application
│       │   ├── auth/
│       │   ├── assessment/
│       │   ├── observation/
│       │   ├── presence/
│       │   ├── privacy/
│       │   ├── projections/
│       │   ├── reports/
│       │   ├── storage/
│       │   ├── migrations/
│       │   ├── tests/
│       │   ├── main.py
│       │   ├── contracts.py
│       │   ├── models.py
│       │   ├── repository.py
│       │   ├── websocket_manager.py
│       │   └── requirements.txt
│       └── frontend/         # React + Vite SPA
│           ├── src/
│           ├── public/
│           ├── package.json
│           └── vite.config.js
├── hackathon spec/           # PRDs, audit reports, implementation plans
├── PRD.md
├── verify_baseline.py
└── README.md
```

---

## Table of contents

- [Overview](#overview)
- [Local setup](#local-setup)
  - [1. Supabase setup](#1-supabase-setup)
  - [2. 100ms setup](#2-100ms-setup)
  - [3. Environment configuration](#3-environment-configuration)
  - [4. Run locally](#4-run-locally)
  - [5. Sanity check](#5-sanity-check)
  - [6. Troubleshooting](#6-troubleshooting)
  - [7. Pre-PR verification](#7-pre-pr-verification)
- [Complete testing guide](#complete-testing-guide)
  - [Prerequisites](#prerequisites)
  - [End-to-end validation flow](#end-to-end-validation-flow)
  - [Completion criteria](#completion-criteria)
- [Contributing](#contributing)

---

## Overview

Chronos is designed for real-time classroom engagement monitoring and identity-aware participation workflows, with privacy built into the architecture from the start.

### Core principles

- **Client-side inference** — all CV processing runs in the browser; no video is sent to any server
- **Embeddings only** — only face embeddings and derived analytics are persisted, never raw frames
- **Real-time telemetry** — WebSocket-based classroom state shared across teacher and student sessions
- **Explainable signals** — every state change carries a reason tag; no black-box verdicts
- **Teacher-first UX** — triage, nudges, and recovery flows optimised for managing 20+ students

---

## Local setup

Use the steps below to run the full Chronos stack locally.

## 1. Supabase setup

Chronos uses Supabase for authentication and database persistence.

### Create a project

Create a new project at [Supabase](https://supabase.com/).

### Disable email confirmations

For local testing, disable email confirmation so test accounts can sign up and log in immediately.

1. Go to **Authentication**
2. Open **Providers**
3. Select **Email**
4. Turn **Confirm email** off

### Create the required tables

The SQL migrations in `main/app/backend/migrations/` are the single source of
truth. Open the **SQL Editor** in Supabase and run them in order:

0. `000_live_preflight.sql` — only for projects that already have the old
   hand-written `identity_embeddings` / `session_analytics` tables. It renames
   those non-destructively and creates the private artifact bucket.
1. `001_secure_platform_foundation.sql`
2. `002_durable_events_and_projections.sql`
3. `003_retention_holds_and_privacy.sql`

Each migration is idempotent (`CREATE TABLE IF NOT EXISTS`) and uses TEXT
identifiers so application IDs such as `ten-00000001` and `usr-sim-01` fit.
Do not create the tables by hand; hand-written tables drift from the repository
code and break authentication, event persistence, and erasure.

If you already created the old hand-written tables, run
`migrations/000_live_preflight.sql` first: it renames the conflicting
`identity_embeddings` and `session_analytics` tables to `legacy_*` instead of
dropping them, so their rows stay available for export.

If you need to roll back the event/projection migration, run
`migrations/002_rollback.sql`.

### Create the storage bucket

The backend defaults to Supabase storage and uploads assessment artifacts to a
bucket named `chronos-artifacts`. Create it once in the Supabase dashboard:

1. Open **Storage**
2. Create a new bucket named `chronos-artifacts`
3. Keep it **private** (do not enable public access)
4. Apply the bucket policies that let the backend service role read/write it

Without this private bucket, resource and answer uploads fail after the storage
provider default changed to Supabase. For local development you can instead set
`STORAGE_PROVIDER=local` and `STORAGE_LOCAL_DIR`.

---

## 2. 100ms setup

Chronos uses 100ms for WebRTC-based video conferencing.

### Create and configure your 100ms app

1. Create a free account at [100ms](https://100ms.live/)
2. Create a new app or workspace
3. Open **Developer settings**
4. Copy the following credentials:
   - **App Access Key**
   - **App Secret**

5. In the 100ms dashboard, create a room and copy:
   - **Room ID**
   - **Space ID** if your setup requires it

6. Open the template used by that room. Turn off **Browser Recording**,
   **HLS/RTMP recording**, **transcription**, and **AI summary** for the host and
   guest roles. `POST /session/{id}/start` returns `412` with the exact
   violation if any recording or transcription permission is enabled.

---

## 3. Environment configuration

Chronos has separate environment files for the backend and frontend.

### Backend

Path:

```bash
main/app/backend/
```

Copy `.env.example` to `.env` and add the following values:

```env
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_SERVICE_ROLE_KEY=your-service-role-key

# Optional. When set, HS256 session tokens are verified locally.
# Leave it unset and Chronos verifies tokens through Supabase Auth using the
# service-role client. The service-role key is never used as a signing secret.
# SUPABASE_JWT_SECRET=your-project-jwt-secret

# Optional. Set to "production" for production deployments. This disables the
# mock auth token path and requires durable storage.
# ENV=production

# Storage: "supabase" (recommended) or "local". When a Supabase client is
# available the default is Supabase. A local provider in production requires
# STORAGE_LOCAL_DIR to point at durable disk.
# STORAGE_PROVIDER=supabase
# STORAGE_LOCAL_DIR=./storage

HMS_ACCESS_KEY=your-hms-access-key
HMS_SECRET=your-hms-secret
HMS_ROOM_ID=your-hms-room-id
HMS_SPACE_ID=your-hms-space-id

# Optional: token lifetime in minutes (default: 120)
HMS_TOKEN_TTL_MINUTES=120

# Optional: allowed frontend origin(s) in production, comma-separated
# CORS_ORIGINS=https://your-frontend.example.com
```

### Frontend

Path:

```bash
main/app/frontend/
```

Copy `.env.example` to `.env` and add the following values:

```env
VITE_SUPABASE_URL=https://your-project.supabase.co
VITE_SUPABASE_ANON_KEY=your-anon-key

VITE_BACKEND_URL=http://localhost:8000
VITE_BACKEND_WS_URL=ws://localhost:8000
VITE_HMS_TOKEN_ENDPOINT=http://localhost:8000/hms-token
VITE_HMS_ENV=dev

# Optional: enable verbose engagement debug logs in development
VITE_DEBUG_LOGS=false
```

---

## 4. Run locally

You will need two terminal sessions.

### Start the backend

```bash
cd main/app/backend
python -m venv venv

# Windows
venv\Scripts\activate

# macOS / Linux
# source venv/bin/activate

pip install -r requirements.txt
uvicorn main:app --reload
```

> **Run one worker.** WebSocket tickets, presence challenges, and the rate
> limiter live in process memory. Do not set `WEB_CONCURRENCY` or
> `UVICORN_WORKERS` above 1: the backend refuses to start with a clear error.
> Moving that state to Redis or another shared store is required before scaling
> horizontally.

### Start the frontend

```bash
cd main/app/frontend
npm install
npm run dev
```

Once both services are running, open: [http://localhost:5173](http://localhost:5173)

---

## 5. Sanity check

Use this quick validation before deeper testing.

### Expected behavior

1. The backend starts without a `Missing required environment variables` error
2. The frontend loads without the red `Environment Configuration Error` screen
3. A teacher can sign up, sign in, choose a role, and access the dashboard
4. A student can join from an incognito window and appear in teacher metrics
5. Ending a session generates a report that appears under **Past Sessions**

---

## 6. Troubleshooting

### `token is expired` during join

- Check that your system clock and timezone are correct
- Confirm your HMS credentials are valid
- Make sure `HMS_TOKEN_TTL_MINUTES` is set to a positive integer

### Frontend shows environment configuration error

- Verify that `main/app/frontend/.env` exists
- Confirm all required `VITE_*` variables are present
- Restart the frontend after updating `.env`

### Student is not visible or engagement is not updating

- Make sure camera permissions were granted
- Confirm the student completed readiness checks
- Verify that the backend is running
- Confirm the frontend WebSocket URL points to the correct backend

### Cross-origin request errors in deployment

- Set `CORS_ORIGINS` in the backend `.env`
- Include the deployed frontend origin(s), comma-separated if more than one

---

## 7. Pre-PR verification

Run these checks before opening a pull request.

### Frontend

```bash
cd main/app/frontend
npm run typecheck   # TypeScript static check
npm run lint
npm run test
npm run build
```

### Backend

Run from a shell where the backend virtual environment is activated:

```bash
cd main/app/backend
python -m compileall .
python -m pytest -m "not load" -q
python -m pytest -m "not load" -q --cov=. --cov-fail-under=80
```

### Baseline script

```bash
python verify_baseline.py
```

---

## Complete testing guide

Use the following flow to validate the product end to end.

## Prerequisites

Before testing, confirm:

1. Backend is running locally
2. Frontend is running locally
3. Environment configuration is complete

---

## End-to-end validation flow

### Step 1: Set up the teacher session

1. Open a standard Chrome window
2. Go to `http://localhost:5173`
3. Click **Sign Up**
4. Create a dummy teacher account
   Example: `teacher@chronos.local` / `password123`
5. Choose the **Teacher** role
6. Complete the readiness flow
7. Grant camera permission
8. Click **Verify & Join as Teacher**

### Step 2: Copy the session link

1. In the teacher dashboard, find the **Meeting ID / Copy Link** control
2. Copy the invite link

### Step 3: Set up the student session

1. Open a Chrome incognito window
2. Paste the invite link
3. Sign up with a different dummy account
   Example: `student@chronos.local` / `password123`
4. Choose the **Student** role

### Step 4: Complete readiness and identity checks

1. Finish the student readiness flow
2. Grant camera permission
3. Make sure the face is clearly visible and centered
4. Click **Verify** to enter the session

### Step 5: Validate real-time tracking

1. Keep the teacher and student windows visible side by side
2. As the student, look directly at the screen
3. Confirm the teacher sees attentive behavior or a higher score
4. Look away for 10 to 15 seconds
5. Confirm the teacher sees the score drop or disengagement indicators
6. Validate that nudges and teacher actions behave as expected

### Step 6: Validate network resilience

1. In the student window, open DevTools with `F12`
2. Open the **Network** tab
3. Set throttling to **Offline**
4. Confirm the reconnect banner appears
5. Switch back to **No throttling**
6. Confirm the session recovers successfully

### Step 7: Validate session report persistence

1. End the session from the teacher dashboard
2. Confirm the session report is generated
3. Open **Past Sessions**
4. Verify that session data persists correctly

---

## Completion criteria

Chronos can be considered working end to end when all of the following pass successfully:

- Authentication
- Teacher and student readiness flows
- Real-time engagement tracking
- WebSocket recovery behavior
- Session analytics persistence
- Report visibility in past sessions

---

## Contributing

1. Work on the `dev` branch
2. Run the full verification suite before opening a PR (see [Pre-PR verification](#7-pre-pr-verification))
3. Open pull requests against `main`
4. Reference any relevant spec from [`hackathon spec/`](hackathon%20spec/) in your PR description
