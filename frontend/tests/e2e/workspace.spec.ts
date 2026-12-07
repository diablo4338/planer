import { workspaceGet } from "./workspace-api";
import { expect, test, type Page } from "@playwright/test";
import { resolve } from "node:path";

type SessionName = "main" | "other" | "invalidation" | "expired" | "logout";
const sessions = JSON.parse(process.env.STAGE3_SESSIONS ?? "{}") as Partial<
  Record<SessionName, string>
>;
const output = resolve(
  process.env.STAGE3_SCREENSHOTS ??
    "../.verification/browser/workspace/screenshots",
);

test.describe.configure({ mode: "serial" });
test.skip(!sessions.main, "Run via tools/verification/verify-browser.ps1");

async function installSession(page: Page, session: SessionName) {
  const target = process.env.PLAYWRIGHT_BASE_URL!;
  await page.context().addCookies([
    {
      name: "family_plan_session",
      value: sessions[session]!,
      url: target,
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
}

async function signedIn(page: Page, session: SessionName = "main") {
  await installSession(page, session);
  await page.goto("/");
  await expect(
    page.getByRole("button", { name: "Профиль и настройки" }),
  ).toBeVisible();
}

async function expand(page: Page, title: string) {
  await page
    .getByRole("button", { name: `Развернуть: ${title}`, exact: true })
    .click();
}

async function openCall(page: Page) {
  await expand(page, "Дом и семья");
  await expand(page, "Детский сад");
  await page.getByRole("button", { name: /^Позвонить в Kita/ }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Позвонить в Kita" }),
  ).toBeVisible();
}

async function screenshot(page: Page, name: string) {
  await page.mouse.move(3, 3);
  await page.screenshot({
    path: resolve(output, name + ".png"),
    animations: "disabled",
  });
}

test("sign-in layout and theme preference", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/");
  await expect(
    page.getByRole("link", { name: "Войти через Google" }),
  ).toHaveAttribute("href", "/api/auth/google");
  await expect(
    page.getByRole("heading", { name: "Family Plan" }),
  ).toBeVisible();
  await screenshot(page, "desktop-login-dark");
  await page.setViewportSize({ width: 390, height: 844 });
  await screenshot(page, "mobile-login-dark");
  await page.getByRole("button", { name: "Тема оформления" }).focus();
  await page.keyboard.press("Enter");
  await page.getByRole("menuitemradio", { name: "Светлая" }).click();
  await page.reload();
  await expect(
    page.getByRole("link", { name: "Войти через Google" }),
  ).toBeVisible();
  await expect(page.locator("html")).not.toHaveClass(/dark/);
  await screenshot(page, "mobile-login-light");
});

test("responsive project tree, detail drawer, permissions and navigation", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  const failedRequests: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") pageErrors.push(message.text());
  });
  page.on("requestfailed", (request) => {
    if (request.failure()?.errorText !== "net::ERR_ABORTED")
      failedRequests.push(request.url());
  });
  page.on("response", (response) => {
    if (response.status() >= 500) failedRequests.push(response.url());
  });
  await page.emulateMedia({ colorScheme: "dark" });
  await signedIn(page);
  await expect(page.getByText("Ветка").first()).toBeVisible();
  await expect(page.getByText("Проекты Алексея")).toHaveCount(0);
  await page.getByRole("button", { name: "Все", exact: true }).click();
  await expect(page.getByText("Проекты Алексея")).toBeVisible();
  await page.getByRole("button", { name: "Мои", exact: true }).click();
  await openCall(page);
  await expect(
    page.getByText("Уточнить наличие свободных мест.", { exact: false }),
  ).toBeVisible();
  await expect(
    page.getByText("26 ноября 2026", { exact: false }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "В работе", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("navigation", { name: "Путь к задаче" }),
  ).toBeVisible();
  await screenshot(page, "desktop-details-dark");
  await page.keyboard.press("Shift+Tab");
  await expect(
    page
      .getByRole("dialog")
      .getByRole("button", { name: "Изменить", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /^Позвонить в Kita/ }),
  ).toBeFocused();
  await screenshot(page, "desktop-tree-dark");
  await page.getByRole("button", { name: /^Детский сад/ }).click();
  await expect(
    page.getByRole("heading", { name: "Сведения о задаче" }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Изменить статус" }),
  ).toHaveCount(0);
  await page.goBack();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  for (const width of [360, 390, 768, 1280, 1440, 1920]) {
    await page.setViewportSize({ width, height: width < 1024 ? 844 : 900 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
    await expect(
      page
        .getByRole("region", { name: "Проекты и задачи" })
        .getByText("Позвонить в Kita", { exact: true }),
    ).toBeVisible();
    if (width === 390) {
      await expand(page, "Личные проекты");
      const longTitle = page.getByText(/^Согласовать подробный список/);
      await expect(longTitle).toBeVisible();
      expect(
        await longTitle.evaluate(
          (element) => element.scrollWidth > element.clientWidth,
        ),
      ).toBe(true);
      await longTitle.click();
      await expect(
        page.getByRole("heading", { name: /^Согласовать подробный список/ }),
      ).toBeVisible();
      await expect(page.getByText(/^Длинное описание/)).toBeVisible();
      await page.getByRole("button", { name: "Закрыть задачу" }).click();
      await page
        .getByRole("button", { name: "Свернуть: Личные проекты" })
        .click();
      await screenshot(page, "mobile-tree-dark");
      await page.getByRole("button", { name: /^Позвонить в Kita/ }).click();
      await expect(
        page.getByRole("heading", { name: "Событие" }),
      ).toBeVisible();
      expect(
        await page
          .getByRole("dialog")
          .evaluate((element) => element.getBoundingClientRect().width),
      ).toBe(width);
      await expect(
        page.getByRole("navigation", { name: "Путь к задаче" }),
      ).toBeVisible();
      await screenshot(page, "mobile-details-dark");
      await page.getByRole("button", { name: "Закрыть задачу" }).click();
      await page
        .getByRole("navigation", { name: "Разделы" })
        .getByRole("button", { name: "Календарь" })
        .click();
      await expect(page.getByRole("grid")).toBeVisible();
      await screenshot(page, "mobile-calendar-dark");
      await page
        .getByRole("navigation", { name: "Разделы" })
        .getByRole("button", { name: "Задачи" })
        .click();
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole("button", { name: "Профиль и настройки" }).click();
  await page.getByRole("menuitemradio", { name: "Светлая" }).click();
  for (const width of [360, 390, 768, 1280, 1440, 1920]) {
    await page.setViewportSize({ width, height: width < 1024 ? 844 : 900 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await screenshot(page, "desktop-tree-light");
  await page.getByRole("button", { name: /^Позвонить в Kita/ }).click();
  await expect(page.getByText("Ответственный")).toBeVisible();
  await expect(
    page.getByRole("navigation", { name: "Путь к задаче" }),
  ).toBeVisible();
  await screenshot(page, "desktop-details-light");
  await page.setViewportSize({ width: 390, height: 844 });
  await screenshot(page, "mobile-details-light");
  await page.getByRole("button", { name: "Закрыть задачу" }).click();
  await page.reload();
  await expect(
    page
      .getByRole("region", { name: "Проекты и задачи" })
      .getByText("Позвонить в Kita", { exact: true }),
  ).toBeVisible();
  await screenshot(page, "mobile-tree-light");
  expect(pageErrors).toEqual([]);
  expect(failedRequests).toEqual([]);
});

test("status changes and conflict refresh use committed backend versions", async ({
  page,
}) => {
  await signedIn(page);
  await openCall(page);
  const panel = page.getByRole("dialog");
  await panel.getByRole("button", { name: "В работе", exact: true }).click();
  await expect(panel.locator('[data-status="in_progress"]')).toBeVisible();

  const userResponse = await page.request.get("/api/users/me");
  const user = await userResponse.json();
  const list = await (await workspaceGet(page, "/api/tasks?scope=my")).json();
  const task = list.find(
    (row: { title: string }) => row.title === "Позвонить в Kita",
  );
  const origin = new URL(page.url()).origin;
  const external = await page.request.post(`/api/tasks/${task.id}/transition`, {
    headers: { Origin: origin, "X-CSRF-Token": user.csrf_token },
    data: { expected_version: task.version, target_status: "done" },
  });
  expect(external.ok()).toBeTruthy();
  await panel.getByRole("button", { name: "Открыта", exact: true }).click();
  await expect(panel.getByRole("alert")).toContainText("Задача изменилась");
  await expect(panel.locator('[data-status="done"]')).toBeVisible();
  await expect(
    panel.getByRole("button", { name: "Открыта", exact: true }),
  ).toBeEnabled();
  await panel.getByRole("button", { name: "Открыта", exact: true }).click();
  await expect(panel.locator('[data-status="open"]')).toBeVisible();
});

test("expired browser session cannot enter the workspace", async ({ page }) => {
  await installSession(page, "expired");
  await page.goto("/");
  await expect(
    page.getByRole("link", { name: "Войти через Google" }),
  ).toBeVisible();
  expect((await page.request.get("/api/users/me")).status()).toBe(401);
  await expect(
    page.getByRole("button", { name: "Профиль и настройки" }),
  ).toHaveCount(0);
});

test("a session invalidated during use returns to sign-in", async ({
  page,
}) => {
  await signedIn(page, "invalidation");
  await expect(page.getByText("Дом и семья", { exact: true })).toBeVisible();
  const user = await (await page.request.get("/api/users/me")).json();
  const reply = await page.request.post("/api/auth/logout", {
    headers: {
      Origin: new URL(page.url()).origin,
      "X-CSRF-Token": user.csrf_token,
    },
  });
  expect(reply.status()).toBe(204);
  await page.getByRole("button", { name: "Все", exact: true }).click();
  await expect(
    page.getByText("Сеанс закончился. Войдите снова."),
  ).toBeVisible();
  await expect(page.getByText("Дом и семья", { exact: true })).toHaveCount(0);
});

test("profile logout discards protected UI and invalidates the session", async ({
  page,
}) => {
  await signedIn(page, "logout");
  await page.getByRole("button", { name: "Профиль и настройки" }).click();
  await page.getByRole("menuitem", { name: "Выйти", exact: true }).click();
  await expect(
    page.getByRole("link", { name: "Войти через Google" }),
  ).toBeVisible();
  expect((await page.request.get("/api/users/me")).status()).toBe(401);
});

test("mobile touch separates expansion, selection and navigation", async ({
  browser,
}) => {
  const page = await browser.newPage({
    baseURL: process.env.PLAYWRIGHT_BASE_URL,
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    await signedIn(page, "other");
    const expander = page.getByRole("button", {
      name: "Развернуть: Дом и семья",
    });
    expect(
      await expander.evaluate((button) => button.getBoundingClientRect().width),
    ).toBeGreaterThanOrEqual(44);
    await expander.tap();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.getByRole("button", { name: /^Детский сад/ }).tap();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.getByRole("button", { name: "Закрыть задачу" }).tap();
    await expect(
      page.getByRole("button", { name: "Свернуть: Дом и семья" }),
    ).toBeVisible();
    await page
      .getByRole("navigation", { name: "Разделы" })
      .getByRole("button", { name: "Календарь" })
      .tap();
    await expect(page.getByRole("grid")).toBeVisible();
  } finally {
    await page.context().close();
  }
});
