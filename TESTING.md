# Testing

Chronos is verified in layers. Every layer is deterministic: no test needs the
internet, a live Supabase project, a live 100ms room, a real camera, or the wall
clock. External boundaries are mocked, time and IDs are seeded, and fixtures are
synthetic.

```
main/app/backend   FastAPI service, pytest
main/app/frontend  React app, Vitest + Playwright
```

## One command

From the repository root:

```bash
npm run verify          # everything CI runs (install, backend, frontend, e2e)
npm run verify:backend  # pytest + coverage gate
npm run verify:frontend # lint + typecheck + build + vitest coverage
npm run verify:e2e      # Playwright (Chromium)
npm run verify:load     # opt-in WebSocket fan-out load/soak
npm run verify:visual   # opt-in visual regression (RUN_VISUAL=1)
```

`scripts/verify.mjs` detects the backend virtualenv (`main/app/backend/.venv`)
and falls back to the system Python. It installs frontend dependencies only
when `node_modules` is missing (or in CI), so a local rerun does not churn the
tree while a dev server holds `esbuild.exe` open.

Current totals: **749 backend tests** (1 deselected load test), **251 frontend
unit/integration tests**, **66 Playwright tests**. Frontend coverage: **85.5%
lines / 73.5% branches**. Backend coverage: **87.7% lines / 81.2% branches**.

## Backend

```bash
cd main/app/backend
python -m venv .venv
.venv/Scripts/pip install -r requirements.txt -r requirements-dev.txt   # Windows
.venv/bin/pip     install -r requirements.txt -r requirements-dev.txt   # Unix

.venv/Scripts/python -m pytest -m "not load" -q --cov=. --cov-report=term
.venv/Scripts/python -m pytest -m load -q -s tests/load                 # opt-in

# Live project smoke (schema, bucket, auth, full session flow). Never runs in CI.
# Windows
$env:RUN_LIVE_SUPABASE_TESTS='1'; .venv\Scripts\python -m pytest tests_live -q
# Unix
RUN_LIVE_SUPABASE_TESTS=1 .venv/bin/python -m pytest tests_live -q
```

- Config: `pytest.ini` (`unit`, `contract`, `privacy`, `security`, `integration`,
  `load` markers; strict markers).
- Coverage config: `.coveragerc` (branch coverage on, tests omitted).
- Gate: `--cov-fail-under=80` for lines; branches are reported and held above
  70% (currently ~86%).
- No live services. `tests/conftest.py` fails closed: it sets `ENV=test`,
  `MOCK_AUTH=1`, mock Supabase/HMS credentials, patches the global app singletons
  onto an in-memory Supabase double, and reseeds `random` for every test.

### Fixtures and doubles (`tests/conftest.py`)

| Fixture / helper | Purpose |
|---|---|
| `DeterministicClock` | frozen/advancing UTC clock |
| `DeterministicIDGenerator` | sequential UUIDs / ids |
| `mock_supabase` / `mock_db_client` | in-memory Supabase double (tables, filters, upserts, storage) |
| `MockEventStore` | append-only store with idempotency and sequences |
| `mock_hms` | 100ms token/recording policy double |
| `test_client` | FastAPI `TestClient` bound to the isolated app |
| `generate_test_jwt(...)` | mints deterministic JWTs with configurable expiry/audience/role |
| `tests/fixtures/*` | synthetic tenants, users, sessions, windows, envelopes |

The mock Supabase applies `eq/gte/gt/lte/lt/in_` filters to reads **and** to
updates/deletes, so destructive code paths are exercised faithfully.

### Backend layers

- `tests/unit` – pure logic: state machine, policy routing, case grouping,
  notification cooldowns, repository, storage, retention, JWT/meeting tokens,
  WebSocket manager, live windows, vision metrics.
- `tests/integration` – FastAPI routes: happy path, authz negatives, validation
  errors, idempotency, resource/answer/assessment slice, report rebuilds.
- `tests/contracts` – envelope, auth context and persistence contracts.
- `tests/privacy` – consent, DSR, legal holds, retention, redaction.
- `tests/security` – tenant isolation, role guards, rate limits, WS admission.
- `tests/observation`, `tests/presence`, `tests/reports` – domain suites.
- `tests/load` – opt-in fan-out/soak (`-m load`).

### Load / soak

`tests/load/test_websocket_fanout.py` drives 50 students (configurable up to the
TestClient’s practical socket limit) sending `OBSERVATION_SAMPLE` heartbeats at
the real cadence against the running app with the fake Supabase, while a teacher
socket receives the broadcast.

```bash
LOAD_STUDENTS=50 LOAD_ROUNDS=20 LOAD_SOAK_SECONDS=600 \
  .venv/bin/python -m pytest -m load -q -s tests/load
```

Thresholds: p95 teacher broadcast latency < 250 ms, zero dropped or duplicated
broadcasts, memory growth < 30 MB. Latest smoke run:
`students=50 rounds=20 sent=1000 received=1000 p95=7.6ms growth=3.6MB`.

Known limit: Starlette’s `TestClient` creates an anyio portal per WebSocket, so
hundreds of simultaneous sockets inside one process are slow/flaky. For a true
200-participant soak, run uvicorn with the fake Supabase and point a locust/k6
script at it; the in-repo harness is the 50-socket reference.

## Frontend

```bash
cd main/app/frontend
npm ci
npm run lint
npm run typecheck
npm run build
npx vitest run --coverage       # unit + integration, jsdom
npx playwright test --config e2e/playwright.config.js
```

- Vitest config: `vitest.config.js`. jsdom, Testing Library, coverage v8.
- Gate: **80% lines / 70% branches** across `src/**` (tests excluded).
  Current: ~82% lines / ~71% branches.
- Shared setup (`src/tests/setup.js`): `matchMedia`, `ResizeObserver`,
  `IntersectionObserver`, `Element.animate`, `<dialog>` modal methods.
- Tests are colocated under `src/tests`. API modules, hooks, pages and panels
  are driven with mocked `fetch`, mocked WebSocket, and mocked Supabase.

### Frontend layers

- `api-clients.test.js` – every API client: request shape, auth header, response
  shapes, error envelopes.
- `hooks.test.jsx` – `use-websocket`, `use-teacher-websocket`,
  `use-classroom-simulator` (message normalisation, reconnect, cleanup).
- `observation.test.js` – observation adapter, browser visibility tracker, vision
  metrics (lighting/sharpness/head pose/EAR).
- `pages-public.test.jsx` – home, auth, role choice, readiness, 404, meeting,
  auth guard.
- `records-and-report.test.jsx` – records list/empty/error/open, local and
  evidence reports, rebuild, PDF export.
- `teacher-flow.test.jsx` – live room, filters, message/remove/end-session
  dialogs, triage queue, report save, auto-join, Escape.
- `student-flow.test.jsx` – join, signals, tabs, resources, answers, health,
  context, privacy drawer.
- `assessment-modal.test.jsx` / `assessment-panels.test.jsx` – publish resources,
  external links, submissions, typed/file answers, draft autosave.
- `panels.test.jsx`, `components-and-join.test.jsx`, `hms-meeting.test.jsx` –
  remaining components, motion system, error boundary, 100ms meeting shell.

### End-to-end (Playwright)

`e2e/playwright.config.js`: Chromium, one worker, fake camera flags, reduced
motion, dev server on `:5176`, `reuseExistingServer` off in CI.

| Spec | Covers |
|---|---|
| `auth`, `home`, `readiness`, `records`, `student-room`, `teacher-room`, `system` | existing journeys and the frozen homepage |
| `journeys` | consent → join → resources → typed answer → nudge, teacher triage batch, assessment publish, reconnect banner, console-error gate, rapid navigation, reduced motion |
| `a11y` | axe (WCAG 2 A/AA) on public and seeded routes; keyboard-only sign-in/role choice; focus visible |
| `perf` | LCP, CLS and long-task blocking budgets per route |
| `visual` | `toHaveScreenshot` baselines (platform-specific, skipped in CI) |

Visual baselines live next to `e2e/specs/visual.spec.js`. Regenerate with:

```bash
RUN_VISUAL=1 npx playwright test --config e2e/playwright.config.js e2e/specs/visual.spec.js --update-snapshots
```

They are named `*-chromium-win32.png`; a different OS produces different font
rasterisation, so `visual.spec.js` skips itself in CI and must be run on the
platform that owns the baselines.

### Accessibility

`@axe-core/playwright` scans every route at `wcag2a`/`wcag2aa` and the suite
fails on **critical** or **serious** violations. The keyboard tests verify a
visible focus ring and that focus is never obscured on the homepage room.

### Performance

Budgets are measured with native `PerformanceObserver` entries
(`largest-contentful-paint`, `layout-shift`, `longtask`) rather than the
Lighthouse CLI:

| Metric | Budget (dev server) |
|---|---|
| LCP | ≤ 4000 ms |
| CLS | ≤ 0.1 (homepage ≤ 0.02) |
| Long-task blocking time | ≤ 1500 ms |

Ruling: Lighthouse adds a large dev dependency and is flaky in headless CI;
the same three user-facing metrics are exposed by the browser and are enough to
catch a real regression. If a full Lighthouse report is ever required, add
`lighthouse` as a dev-only dependency and mirror these budgets.

## CI

`.github/workflows/verify.yml` (push to `dev`/`test/quality-pass`/`main`, PRs to
`dev`/`main`) runs three jobs with pip/npm/Playwright caching and
`cancel-in-progress` concurrency:

1. **backend** — Python 3.12, venv, `pytest -m "not load"`
   with coverage gate, per-directory coverage in the job summary, coverage
   artifact.
2. **frontend** — Node 22, `npm ci`, lint, typecheck, build,
   `vitest run --coverage` (gate enforced), coverage artifact.
3. **e2e** — Chromium via Playwright (a11y + journeys + perf; visual skipped),
   failure artifacts (`test-results`, `playwright-report`).

There are no secrets in CI: every credential is a fixture.

## Adding a test

- **Backend**: put it under the matching `tests/<layer>/test_*.py`, mark it
  (`@pytest.mark.unit`, `security`, `privacy`, `contract`, …), use
  `mock_supabase`/`test_client`/`generate_test_jwt`, and never call the network.
  A test that needs a live service belongs under `tests/integration` or
  `tests/load` and must be opt-in.
- **Frontend unit/integration**: create `src/tests/<area>.test.jsx`, mock the API
  module or `fetch` at the boundary, render the real component, and assert what
  the user sees. Prefer role/label queries. For motion-sensitive UI set
  `?motion=off` in the URL or use `prefers-reduced-motion`.
- **E2E**: add a spec under `e2e/specs`, seed `sessionStorage` with
  `seedSession`, mock sockets with `mockTeacherSocket`/`mockStudentSocket`, and
  synchronise on visible state — never `waitForTimeout`.

## Coverage policy and exceptions

The gate is global (every source file), not per-module. A file may only be
excluded when a meaningful test is impossible, with the reason written here.
There are currently **no excluded source files**.

Known intentional gaps:

- The camera pipeline in `engagement-tracker.jsx` and the face model loader in
  `utils/embedder.js` are exercised through the browser e2e (fake camera) and
  through mocked modules in unit tests; the model files themselves are never
  downloaded in tests.
- The 200-socket soak needs a real uvicorn process; the in-repo harness stops at
  the TestClient limit (see above).
- Visual baselines are platform-specific; they run locally/on the owning
  platform, not in the Linux CI job.

## Determinism rules

- No `sleep`/`waitForTimeout` as synchronisation; wait for visible state,
  polling assertions, or fake timers.
- Freeze or inject time; never assert on “now”.
- Seed randomness and IDs through the provided factories.
- Mock at the boundary (HTTP, WebSocket, Supabase, 100ms, camera) — not inside
  the code under test.
