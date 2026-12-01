import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { mockBackend, mockStudentSocket, mockSupabaseSignIn, mockTeacherSocket, seedSession, FAKE_USER } from "../helpers.js";

const ROUTES = [
  { name: "home", path: "/?motion=off" },
  { name: "sign in", path: "/signin" },
  { name: "sign up", path: "/signup" },
  { name: "not found", path: "/this-route-does-not-exist" },
];

const SEEDED_ROUTES = [
  { name: "choose role", path: "/choose-role", role: "teacher" },
  { name: "readiness", path: "/readiness", role: "teacher" },
  { name: "records", path: "/records", role: "teacher" },
  { name: "teacher desk", path: "/teacher", role: "teacher" },
  { name: "student desk", path: "/student", role: "student" },
];

async function scan(page) {
  return new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa"])
    .analyze();
}

function blocking(violations) {
  return violations.filter((violation) => ["critical", "serious"].includes(violation.impact));
}

test.describe("accessibility", () => {
  for (const route of ROUTES) {
    test(`${route.name} has no blocking axe violations`, async ({ page }) => {
      await page.goto(route.path);
      await page.waitForLoadState("networkidle");
      const results = await scan(page);
      expect(blocking(results.violations), JSON.stringify(blocking(results.violations), null, 2)).toEqual([]);
    });
  }

  for (const route of SEEDED_ROUTES) {
    test(`${route.name} has no blocking axe violations`, async ({ page }) => {
      await seedSession(page, { role: route.role });
      await mockBackend(page);
      if (route.role === "teacher") await mockTeacherSocket(page);
      else await mockStudentSocket(page);
      await page.goto(route.path);
      await page.waitForLoadState("networkidle");
      const results = await scan(page);
      expect(blocking(results.violations), JSON.stringify(blocking(results.violations), null, 2)).toEqual([]);
    });
  }

  test("keyboard-only walk of sign in and role choice", async ({ page }) => {
    await page.goto("/signin?motion=off");
    await page.keyboard.press("Tab");
    await expect(page.locator(":focus")).toBeVisible();
    await page.getByLabel("Email address").focus();
    await page.keyboard.type("teacher@chronos.local");
    await page.keyboard.press("Tab");
    await page.keyboard.type("secret");
    await page.keyboard.press("Enter");
    // The provider is not mocked here: an alert is the keyboard-reachable result.
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(page.locator(":focus")).toHaveAttribute("role", "alert");

    await mockSupabaseSignIn(page, { ok: true });
    await page.route(/\/auth\/role$/, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ status: "success", role: "teacher" }),
      }),
    );
    await page.goto("/signin?motion=off");
    await page.locator("#email").fill(FAKE_USER.email);
    await page.locator("#password").fill("secret");
    await page.getByRole("button", { name: /^sign in$/i }).click();
    await expect(page).toHaveURL(/\/choose-role$/);

    const teacher = page.getByRole("button", { name: /Continue as teacher/i });
    await teacher.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/readiness/);
  });

  test("focus is visible and never fully hidden on the home room", async ({ page }) => {
    await page.goto("/?motion=off");
    const desk = page.getByRole("button", { name: /R\.K\.,/ }).first();
    await desk.focus();
    const outline = await desk.evaluate((node) => {
      const style = window.getComputedStyle(node);
      return {
        outlineWidth: style.outlineWidth,
        outlineStyle: style.outlineStyle,
        boxShadow: style.boxShadow,
      };
    });
    expect(
      outline.outlineStyle !== "none" && outline.outlineWidth !== "0px"
        ? true
        : outline.boxShadow !== "none",
    ).toBe(true);

    const box = await desk.boundingBox();
    expect(box.y).toBeGreaterThanOrEqual(0);
  });
});
