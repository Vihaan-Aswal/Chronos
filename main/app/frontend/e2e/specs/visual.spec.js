import { test, expect } from "@playwright/test";
import { mockBackend, mockStudentSocket, mockTeacherSocket, seedSession } from "../helpers.js";

/**
 * Visual regression baselines are platform-specific (font rasterisation).
 * They are generated and compared on the local Chromium; CI skips this file
 * unless RUN_VISUAL=1 is set on a matching platform.
 */
const RUN_VISUAL = process.env.RUN_VISUAL === "1" || !process.env.CI;

const WIDTHS = [
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1280, height: 900 },
  { width: 1920, height: 1080 },
];

const ANALYTICS_LIST = {
  sessions: [
    {
      id: "r1",
      session_id: "default-session",
      start_time: "2026-11-10T09:00:00Z",
      total_students: 8,
      duration_minutes: 42,
      avg_engagement_score: 0.68,
      tpi: 74,
    },
  ],
};

async function settle(page) {
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => document.fonts?.ready);
  // Hide carets and any blinking cursor so screenshots stay stable.
  await page.addStyleTag({ content: "* { caret-color: transparent !important; }" });
}

test.describe("visual regression", () => {
  test.skip(!RUN_VISUAL, "Visual baselines are platform-specific; run with RUN_VISUAL=1");

  for (const viewport of WIDTHS) {
    test(`home at ${viewport.width}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await page.goto("/?motion=off");
      await settle(page);
      await expect(page).toHaveScreenshot(`home-${viewport.width}.png`, {
        fullPage: true,
        maxDiffPixelRatio: 0.005,
        animations: "disabled",
      });
    });
  }

  for (const width of [390, 1280]) {
    test(`sign in at ${width}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/signin?motion=off");
      await settle(page);
      await expect(page).toHaveScreenshot(`signin-${width}.png`, {
        fullPage: true,
        maxDiffPixelRatio: 0.005,
        animations: "disabled",
      });
    });

    test(`not found at ${width}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/this-route-does-not-exist?motion=off");
      await settle(page);
      await expect(page).toHaveScreenshot(`notfound-${width}.png`, {
        fullPage: true,
        maxDiffPixelRatio: 0.005,
        animations: "disabled",
      });
    });

    test(`choose role at ${width}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await seedSession(page, { role: "teacher" });
      await page.goto("/choose-role?motion=off");
      await settle(page);
      await expect(page).toHaveScreenshot(`choose-${width}.png`, {
        fullPage: true,
        maxDiffPixelRatio: 0.005,
        animations: "disabled",
      });
    });

    test(`records at ${width}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await seedSession(page, { role: "teacher" });
      await page.route(/\/session\/analytics\/list/, (route) =>
        route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(ANALYTICS_LIST) }),
      );
      await page.goto("/records?motion=off");
      await settle(page);
      await expect(page).toHaveScreenshot(`records-${width}.png`, {
        fullPage: true,
        maxDiffPixelRatio: 0.005,
        animations: "disabled",
        mask: [page.locator(".record-date")],
      });
    });

    test(`teacher live at ${width}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await seedSession(page, { role: "teacher" });
      await mockBackend(page);
      await mockTeacherSocket(page);
      await page.goto("/teacher?preview=live&motion=off");
      const railToggle = page.getByRole("button", { name: /^Students$/ });
      if (await railToggle.isVisible().catch(() => false)) await railToggle.click();
      await expect(page.locator(".room-row").first()).toBeVisible();
      await settle(page);
      await expect(page).toHaveScreenshot(`teacher-live-${width}.png`, {
        maxDiffPixelRatio: 0.005,
        animations: "disabled",
        mask: [page.locator(".room-kpi .num")],
      });
    });

    test(`student live at ${width}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await seedSession(page, { role: "student" });
      await mockStudentSocket(page);
      await page.goto("/student?preview=live&motion=off");
      const signalsToggle = page.getByRole("button", { name: /^Your signals$/ });
      if (await signalsToggle.isVisible().catch(() => false)) await signalsToggle.click();
      await expect(page.getByRole("heading", { name: /Your signals/i })).toBeVisible();
      await settle(page);
      await expect(page).toHaveScreenshot(`student-live-${width}.png`, {
        maxDiffPixelRatio: 0.005,
        animations: "disabled",
        ...(width === 1280
          ? { mask: [page.locator(".camera-well video")] }
          : {}),
      });
    });
  }

  test("teacher empty room at 1280", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await seedSession(page, { role: "teacher" });
    await mockBackend(page);
    await page.goto("/teacher?preview=live&motion=off");
    await expect(page.getByText("No students yet")).toBeVisible();
    await settle(page);
    await expect(page).toHaveScreenshot("teacher-empty-1280.png", {
      maxDiffPixelRatio: 0.005,
      animations: "disabled",
    });
  });

  test("session record at 1280", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await seedSession(page, { role: "teacher" });
    await mockBackend(page);
    await mockTeacherSocket(page);
    await page.goto("/teacher?preview=live&motion=off");
    await expect(page.locator(".room-row").first()).toBeVisible();
    await page.getByRole("button", { name: /^End session$/ }).click();
    await page.getByRole("dialog", { name: /End the session/i }).getByRole("button", { name: /^End session$/ }).click();
    await expect(page.getByRole("heading", { name: /^Session record$/ })).toBeVisible();
    await settle(page);
    await expect(page.getByRole("dialog", { name: /^Session record$/ })).toHaveScreenshot("report-1280.png", {
      maxDiffPixelRatio: 0.005,
      animations: "disabled",
    });
  });
});
