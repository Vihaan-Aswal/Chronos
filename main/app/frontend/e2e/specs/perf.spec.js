import { test, expect } from "@playwright/test";
import { mockBackend, mockStudentSocket, mockTeacherSocket, seedSession } from "../helpers.js";

/**
 * Performance budgets measured with native browser performance entries
 * (LCP, CLS, long-task blocking time) instead of the Lighthouse CLI.
 * Rationale and thresholds live in TESTING.md. Budgets measured against the
 * Vite dev server are deliberately looser than production; the production
 * preview is the reference.
 */
const BUDGETS = {
  lcpMs: 4000,
  cls: 0.1,
  blockingMs: 1500,
};

const METRICS = ["lcpMs", "cls", "blockingMs"];

async function measure(page, path) {
  await page.addInitScript(() => {
    window.__perf = { lcp: 0, cls: 0, blocking: 0 };
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) window.__perf.lcp = entry.startTime;
    }).observe({ type: "largest-contentful-paint", buffered: true });
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (!entry.hadRecentInput) window.__perf.cls += entry.value;
      }
    }).observe({ type: "layout-shift", buffered: true });
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        window.__perf.blocking += Math.max(0, entry.duration - 50);
      }
    }).observe({ type: "longtask", buffered: true });
  });
  await page.goto(path);
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => document.fonts?.ready);
  await page.waitForTimeout(500);
  const raw = await page.evaluate(() => window.__perf);
  return {
    lcpMs: Math.round(raw.lcp),
    cls: Number(raw.cls.toFixed(4)),
    blockingMs: Math.round(raw.blocking),
  };
}

function expectWithinBaseline(name, metrics) {
  const problems = METRICS.filter((key) => metrics[key] > BUDGETS[key]).map(
    (key) => `${name} ${key}=${metrics[key]} > ${BUDGETS[key]}`,
  );
  expect(problems, problems.join("\n")).toEqual([]);
}

test.describe("performance budgets", () => {
  test("homepage", async ({ page }) => {
    const metrics = await measure(page, "/?motion=off");
    console.log(`[perf] home ${JSON.stringify(metrics)}`);
    expectWithinBaseline("home", metrics);
    // The frozen homepage must not regress at all against its recorded baseline.
    expect(metrics.cls).toBeLessThanOrEqual(0.02);
  });

  test("auth pages", async ({ page }) => {
    for (const path of ["/signin", "/signup"]) {
      const metrics = await measure(page, path);
      console.log(`[perf] ${path} ${JSON.stringify(metrics)}`);
      expectWithinBaseline(path, metrics);
    }
  });

  test("records and readiness", async ({ page }) => {
    await seedSession(page, { role: "teacher" });
    await page.route(/\/session\/analytics\/list/, (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ sessions: [] }) }),
    );
    for (const path of ["/records", "/readiness", "/choose-role"]) {
      const metrics = await measure(page, path);
      console.log(`[perf] ${path} ${JSON.stringify(metrics)}`);
      expectWithinBaseline(path, metrics);
    }
  });

  test("live rooms", async ({ page }) => {
    await seedSession(page, { role: "teacher" });
    await mockBackend(page);
    await mockTeacherSocket(page);
    const teacher = await measure(page, "/teacher?preview=live&motion=off");
    console.log(`[perf] teacher ${JSON.stringify(teacher)}`);
    expectWithinBaseline("teacher", teacher);

    await seedSession(page, { role: "student" });
    await mockStudentSocket(page);
    const student = await measure(page, "/student?preview=live&motion=off");
    console.log(`[perf] student ${JSON.stringify(student)}`);
    expectWithinBaseline("student", student);
  });
});
