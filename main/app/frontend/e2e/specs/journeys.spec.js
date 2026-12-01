import { test, expect } from "@playwright/test";
import { FAKE_USER, mockBackend, mockStudentSocket, mockTeacherSocket, mockWebSocketTicket, seedSession } from "../helpers.js";

function collectPageErrors(page) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const text = message.text();
    // Chromium emits this deprecation for the Vite HMR client, not the app.
    if (text.includes("Permissions policy violation: unload")) return;
    errors.push(`console: ${text}`);
  });
  return errors;
}

const RESOURCES = [
  {
    resource_id: "res-1",
    session_id: "default-session",
    type: "uploaded_pdf",
    title: "Question paper",
    description: "Answer all four questions",
    storage_path: "files/paper.pdf",
    size_bytes: 2048,
    required: true,
    is_primary: true,
  },
];

const CASES = {
  status: "success",
  session_id: "default-session",
  count: 1,
  cases: [
    {
      case_id: "case-1",
      participant_id: "s-dev",
      display_name: "s-dev",
      status: "OPEN",
      priority: "ACTION_REQUIRED",
      category: "ATTENTION_CONCERN",
      student_context_count: 1,
      self_recovery_attempted: false,
      teacher_action_count: 0,
      reason_codes: ["ORIENTATION_AWAY"],
      warning_streak: 3,
      priority_level: "ACTION_REQUIRED",
      coverage_ratio: 0.9,
      identity_state: "verified",
    },
  ],
};

test.describe("student journey", () => {
  test("join with consent, read resources, answer, and receive a nudge", async ({ page }) => {
    await seedSession(page, { role: "student" });
    await mockStudentSocket(page, { nudge: true });
    await page.route(/\/resources(\?|$)/, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(RESOURCES),
      }),
    );
    await page.route(/\/resources\/[^/]+\/access/, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ resource_id: "res-1", access_url: "about:blank", expires_in_seconds: 900 }),
      }),
    );
    await page.route(/\/resources\/[^/]+\/events/, (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ status: "success" }) }),
    );
    await page.route(/\/answers\/mine/, (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([]) }),
    );
    await page.route(/\/answers\/draft/, (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ answer_id: "d1", version: 0, status: "DRAFT" }) }),
    );
    await page.route(/\/answers\/submit/, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ answer_id: "a1", session_id: "default-session", participant_id: FAKE_USER.id, version: 1, status: "SUBMITTED" }),
      }),
    );

    await page.goto("/readiness?motion=off");
    await expect(page.getByRole("heading", { name: /Before you/i })).toBeVisible();
    await page.getByRole("button", { name: /Review privacy/i }).click();
    await expect(page.getByRole("heading", { name: /Privacy & Consent Transparency/i })).toBeVisible();
    await page.getByRole("button", { name: /Join in Camera-Optional Mode/i }).last().click();
    await expect(page).toHaveURL(/\/student/);
    await expect(page.getByText("Look at the board for step 3.")).toBeVisible({ timeout: 10000 });

    await page.getByRole("tab", { name: /Resources/i }).click();
    await expect(page.getByRole("heading", { name: "Question paper" })).toBeVisible();
    await page.getByRole("button", { name: /View Question Paper/i }).click();
    await expect(page.getByRole("dialog", { name: /Question paper/i })).toBeVisible();
    await page.getByRole("button", { name: /Close viewer/i }).click();

    await page.getByRole("tab", { name: /^Answer$/ }).click();
    await page.getByPlaceholder(/Type your essay/i).fill("My typed answer for the paper.");
    await page.getByRole("button", { name: /Submit Typed Answer/i }).click();
    await expect(page.getByText(/submitted successfully/i)).toBeVisible();

    await page.getByRole("tab", { name: /^Health$/ }).click();
    await expect(page.getByRole("heading", { name: /System Health/i })).toBeVisible();

    await page.getByRole("tab", { name: /^Signals$/ }).click();
    await expect(page.getByRole("heading", { name: /Your signals/i })).toBeVisible();
  });

  test("a lost socket surfaces the reconnect banner", async ({ page }) => {
    await seedSession(page, { role: "student" });
    await mockWebSocketTicket(page);
    await page.routeWebSocket(/\/ws\/engagement\//, (ws) => {
      ws.close();
    });
    await page.goto("/student?preview=live&motion=off");
    await expect(page.getByText(/Connection lost\. Reconnecting/i)).toBeVisible({ timeout: 15000 });
  });
});

test.describe("teacher journey", () => {
  test("triage queue executes a batch action and refreshes the cases", async ({ page }) => {
    await seedSession(page, { role: "teacher" });
    await mockBackend(page);
    await mockTeacherSocket(page);
    let caseRequests = 0;
    await page.route(/\/api\/v1\/sessions\/[^/]+\/cases$/, (route) => {
      caseRequests += 1;
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(CASES) });
    });
    const batchBodies = [];
    await page.route(/\/cases\/actions$/, (route) => {
      batchBodies.push(JSON.parse(route.request().postData() || "{}"));
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ status: "success", action_id: "act-1", cases_affected: 1 }),
      });
    });

    await page.goto("/teacher?preview=live&sessionId=ses-1&motion=off");
    await page.getByRole("tab", { name: /Triage queue/i }).click();
    await expect(page.getByRole("heading", { name: /Exception & Triage Queue/i })).toBeVisible();
    await expect(page.getByText("s-dev").first()).toBeVisible();
    await page.getByRole("checkbox", { name: /Select case s-dev/i }).check();
    await page.getByRole("button", { name: /^Resolve$/ }).last().click();
    await expect.poll(() => batchBodies.length).toBeGreaterThan(0);
    expect(batchBodies[0].case_ids).toEqual(["case-1"]);
    expect(batchBodies[0].action_type).toMatch(/resolve/);
    await expect.poll(() => caseRequests).toBeGreaterThan(1);
  });

  test("assessment management publishes an external link", async ({ page }) => {
    await seedSession(page, { role: "teacher" });
    await mockBackend(page);
    await page.route(/\/resources(\?|$)/, (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([]) }),
    );
    await page.route(/\/submissions/, (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ submissions: [], items: [] }) }),
    );
    const linkBodies = [];
    await page.route(/\/resources\/external-link/, (route) => {
      linkBodies.push(JSON.parse(route.request().postData() || "{}"));
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          resource_id: "res-new",
          session_id: "default-session",
          type: "external_link",
          title: "Reference",
          declared_url: "https://example.com/ref",
        }),
      });
    });

    await page.goto("/teacher?motion=off");
    await page.getByRole("button", { name: /Assessment & resources/i }).click();
    const modal = page.getByRole("dialog", { name: /Assessment Management/i });
    await expect(modal).toBeVisible();
    await modal.getByRole("button", { name: /\+ External Link/i }).click();
    await modal.getByLabel(/HTTPS Destination URL/i).fill("https://example.com/ref");
    await modal.getByLabel(/Display Title/i).fill("Reference");
    await modal.getByRole("button", { name: /Add External Link/i }).click();
    await expect(modal.getByRole("status")).toContainText(/published|added/i);
    expect(linkBodies[0].declared_url).toBe("https://example.com/ref");
  });
});

test.describe("system resilience", () => {
  test("public routes render without console errors", async ({ page }) => {
    const errors = collectPageErrors(page);
    for (const route of ["/?motion=off", "/signin", "/signup", "/this-route-does-not-exist"]) {
      await page.goto(route);
      await page.waitForLoadState("networkidle");
    }
    expect(errors, errors.join("\n")).toEqual([]);
  });

  test("rapid navigation between routes does not leak or crash", async ({ page }) => {
    await seedSession(page, { role: "teacher" });
    await mockBackend(page);
    await mockTeacherSocket(page);
    for (const route of ["/", "/records", "/teacher", "/choose-role", "/readiness", "/teacher?preview=live", "/"]) {
      await page.goto(route);
      await page.waitForLoadState("domcontentloaded");
    }
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  });

  test("reduced motion and the kill switch keep the homepage content visible", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/?motion=off");
    await expect(page.getByRole("heading", { name: /Notice the room/i })).toBeVisible();
    await expect(page.getByRole("tablist", { name: /Session moment/i })).toBeVisible();
    const armed = await page.locator(".is-armed").count();
    expect(armed).toBe(0);
  });
});
