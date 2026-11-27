import { expect, test } from "@playwright/test";

test("serves the placeholder and the API on the same origin", async ({
  page,
}, testInfo) => {
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Family Plan" }),
  ).toBeVisible();
  const health = await page.evaluate(async () => {
    const response = await fetch("/api/health");
    return { status: response.status, body: await response.json() };
  });
  expect(health).toEqual({ status: 200, body: { status: "ok" } });

  const missing = await page.request.get("/api/missing");
  expect(missing.status()).toBe(404);
  expect(missing.headers()["content-type"]).toContain("application/json");

  await page.screenshot({ path: testInfo.outputPath("scaffold.png") });
});
