import { workspaceGet } from "./workspace-api";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

type FixtureSessions = Partial<
  Record<
    | "audit-a"
    | "audit-b"
    | "audit-a-next"
    | "audit-rotation"
    | "audit-rotation-next"
    | "audit-rotation-other"
    | "audit-late"
    | "audit-late-next",
    string
  >
>;
const sessions = JSON.parse(
  process.env.STAGE3_SESSIONS ?? "{}",
) as FixtureSessions;
const origin = process.env.PLAYWRIGHT_BASE_URL!;
const title = "Позвонить в Kita";

test.skip(
  !sessions["audit-a"],
  "Run via the isolated Stage 3.1 browser runner",
);

async function install(context: BrowserContext, name: keyof FixtureSessions) {
  await context.addCookies([
    {
      name: "family_plan_session",
      value: sessions[name]!,
      url: origin,
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
}

async function expectProfile(page: Page, initial: string) {
  await expect(
    page.getByRole("button", { name: "Профиль и настройки" }),
  ).toHaveText(initial);
}

async function logout(page: Page) {
  await page.getByRole("button", { name: "Профиль и настройки" }).click();
  await page.getByRole("menuitem", { name: "Выйти", exact: true }).click();
  await expect(
    page.getByRole("link", { name: "Войти через Google" }),
  ).toBeVisible();
}

async function openCall(page: Page) {
  for (const branch of ["Дом и семья", "Детский сад"]) {
    const expander = page.getByRole("button", {
      name: `Развернуть: ${branch}`,
      exact: true,
    });
    await expect(
      page.getByRole("button", {
        name: new RegExp(`^(Развернуть|Свернуть): ${branch}$`),
      }),
    ).toBeVisible();
    if (await expander.isVisible()) await expander.click();
  }
  await page.getByRole("button", { name: new RegExp(`^${title}`) }).click();
  await expect(
    page
      .getByRole("dialog")
      .getByRole("button", { name: "Готова", exact: true }),
  ).toBeEnabled();
}

async function task(page: Page) {
  const list = await workspaceGet(page, "/api/tasks?scope=all");
  expect(list.status()).toBe(200);
  const rows = (await list.json()) as {
    id: string;
    title: string;
    status: string;
    version: number;
  }[];
  const row = rows.find((entry) => entry.title === title)!;
  expect(row).toBeDefined();
  return row;
}

function gate() {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { waiting, release };
}

test("two tabs synchronize logout and account switching, retaining only per-user preferences", async ({
  page,
  context,
}) => {
  await install(context, "audit-a");
  await page.goto("/");
  await expectProfile(page, "М");
  await page.getByRole("button", { name: "Все", exact: true }).click();
  await openCall(page);
  const before = await task(page);
  const posted: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/transition")) posted.push(request.method());
  });

  const second = await context.newPage();
  await second.goto("/");
  await expectProfile(second, "М");
  await expect(page.getByRole("dialog")).toBeVisible();
  await logout(second);
  await expect(
    page.getByRole("link", { name: "Войти через Google" }),
  ).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await install(context, "audit-b");
  await second.reload();
  await expectProfile(second, "А");
  await expectProfile(page, "А");
  await expect(
    page.getByRole("button", { name: "Мои", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  expect(posted).toEqual([]);
  expect(await task(second)).toEqual(before);

  await logout(second);
  await expect(
    page.getByRole("link", { name: "Войти через Google" }),
  ).toBeVisible();
  await install(context, "audit-a-next");
  await second.reload();
  await expectProfile(page, "М");
  await expect(
    page.getByRole("button", { name: "Все", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(
    page.getByRole("button", { name: new RegExp(`^${title}`) }),
  ).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("stale UI is rejected by real CSRF checks after another-account and same-account rotation", async ({
  page,
  context,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "BroadcastChannel", {
      configurable: true,
      value: undefined,
    });
    // Exercise the HTTP boundary even when this stale tab misses both refresh signals.
    window.addEventListener(
      "visibilitychange",
      (event) => event.stopImmediatePropagation(),
      true,
    );
  });
  await install(context, "audit-rotation");
  await page.goto("/");
  await expectProfile(page, "М");

  async function attempt(next: keyof FixtureSessions) {
    await openCall(page);
    const committed = await task(page);
    let writes = 0;
    const observe = (request: import("@playwright/test").Request) => {
      if (request.url().endsWith("/transition")) writes++;
    };
    page.on("request", observe);
    let response;
    try {
      const second = await context.newPage();
      await second.goto("/");
      await expectProfile(second, "М");
      await logout(second);
      await install(context, next);
      await second.reload();
      await expectProfile(second, next === "audit-rotation-other" ? "А" : "М");
      const forbidden = page.waitForResponse((reply) =>
        reply.url().endsWith("/transition"),
      );
      await page
        .getByRole("dialog")
        .getByRole("button", { name: "Готова", exact: true })
        .click();
      response = await forbidden;
      expect(response.status()).toBe(403);
      expect((await response.json()).error.code).toBe("csrf_rejected");
      expect(await task(second)).toEqual(committed);
      await second.close();
    } finally {
      page.off("request", observe);
    }
    expect(writes).toBe(1);
    await expectProfile(page, next === "audit-rotation-other" ? "А" : "М");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByText("Статус обновлён")).toHaveCount(0);
  }

  await attempt("audit-rotation-next");
  await attempt("audit-rotation-other");
});

test("a committed write whose response arrives after same-user login stays out of the new workspace", async ({
  page,
  context,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await install(context, "audit-late");
  await page.goto("/");
  await expectProfile(page, "М");
  const before = await task(page);
  await openCall(page);
  const committed = gate();
  const send = gate();
  await page.route("**/transition", async (route) => {
    const response = await route.fetch();
    committed.release();
    await send.waiting;
    await route.fulfill({ response });
  });
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Готова", exact: true })
    .click();
  try {
    await committed.waiting;
    const second = await context.newPage();
    await second.goto("/");
    await expectProfile(second, "М");
    await logout(second);
    await expect(
      page.getByRole("link", { name: "Войти через Google" }),
    ).toBeVisible();

    await install(context, "audit-late-next");
    await second.reload();
    await expectProfile(page, "М");
    expect(await task(second)).toMatchObject({
      status: "done",
      version: before.version + 1,
    });

    const response = page.waitForResponse("**/transition");
    send.release();
    expect((await response).status()).toBe(200);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByText("Статус обновлён")).toHaveCount(0);
    expect(pageErrors).toEqual([]);
  } finally {
    send.release();
  }
});
