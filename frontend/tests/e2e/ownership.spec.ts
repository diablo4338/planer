import { expect, test, type Locator, type Page } from "@playwright/test";
import { resolve } from "node:path";

const sessions = JSON.parse(process.env.STAGE3_SESSIONS ?? "{}") as Record<
  string,
  string
>;
const before = process.env.OWNERSHIP_BEFORE === "1";
const origin = process.env.PLAYWRIGHT_BASE_URL!;
const project = "План семейной поездки";
const own = "Проверить документы";
const assigned = "Заказать билеты";
const unassigned = "Уточнить расписание музея";
const hotel = "Подтвердить бронь гостиницы";
const longName = "Александра Константиновна Волкова-Миронова";

test.skip(
  process.env.OWNERSHIP_BEFORE === undefined,
  "Run through the isolated Stage 5.1 stack",
);

const tree = (page: Page) =>
  page.getByRole("region", { name: "Проекты и задачи" });
const row = (page: Page, title: string) =>
  tree(page)
    .locator(".task-row")
    .filter({
      has: page.getByRole("button", { name: new RegExp("^" + title) }),
    });
const calendar = (page: Page) =>
  page.getByRole("complementary", { name: "Календарь" });
const card = (page: Page, title: string) =>
  calendar(page)
    .locator(".calendar-event")
    .filter({
      has: page
        .locator(".calendar-event-title")
        .and(page.getByText(title, { exact: true })),
    });
const day = (page: Page, number: string) =>
  calendar(page).locator(`[data-day="2027-06-${number}"] button`);
const switchTab = (page: Page, name: string) =>
  page
    .getByRole("navigation", { name: "Разделы" })
    .getByRole("button", { name })
    .click();
const scope = (page: Page, name: "Мои" | "Все") =>
  page
    .getByRole("group", { name: "Область задач" })
    .getByRole("button", { name, exact: true })
    .click();

async function signIn(page: Page, token: string) {
  await page.context().addCookies([
    {
      name: "family_plan_session",
      value: sessions[token]!,
      url: origin,
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  await page.goto("/");
  await expect(
    page.getByRole("button", { name: "Профиль и настройки" }),
  ).toBeVisible();
}

async function capture(page: Page, name: string) {
  await page.mouse.move(2, 2);
  await page.screenshot({
    path: resolve(
      process.env.OWNERSHIP_SCREENSHOTS ??
        "../.verification/browser/ownership/screenshots",
      `${before ? "before" : "after"}-${name}.png`,
    ),
    animations: "disabled",
  });
}

async function checkOverflow(page: Page) {
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(page.viewportSize()!.width);
}

async function contrast(
  element: Locator,
  property: "color" | "backgroundColor" | "borderInlineStartColor",
  backdrop: Locator,
) {
  const foreground = await element.evaluate(
    (node, attribute) => getComputedStyle(node)[attribute],
    property,
  );
  const background = await backdrop.evaluate((node) => {
    for (
      let current: Element | null = node;
      current;
      current = current.parentElement
    ) {
      const color = getComputedStyle(current).backgroundColor;
      if (color !== "rgba(0, 0, 0, 0)") return color;
    }
    return "";
  });
  const luminance = (color: string) => {
    const channels = color.match(/\d+/g)?.slice(0, 3).map(Number) ?? [];
    expect(channels).toHaveLength(3);
    const [r, g, b] = channels.map((channel) => {
      const value = channel / 255;
      return value <= 0.04045
        ? value / 12.92
        : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const values = [luminance(foreground), luminance(background)];
  return (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05);
}

async function checkPalette(page: Page) {
  const mixed = day(page, "17");
  const otherRow = row(page, project);
  const ratios: Record<string, number> = {};
  for (const number of ["15", "16", "17"]) {
    const cell = day(page, number);
    const markers = cell.locator(".calendar-marker-dot");
    for (const [index, marker] of (await markers.all()).entries()) {
      ratios[`day ${number} marker ${index + 1}`] = await contrast(
        marker,
        "backgroundColor",
        cell,
      );
    }
  }
  expect(
    (
      await mixed
        .locator(".calendar-marker-dot")
        .evaluateAll((dots) =>
          dots.map((dot) => getComputedStyle(dot).backgroundColor),
        )
    )[0],
  ).not.toBe(
    await mixed
      .locator(".calendar-marker-dot")
      .last()
      .evaluate((dot) => getComputedStyle(dot).backgroundColor),
  );
  await day(page, "15").hover();
  ratios["hovered day marker"] = await contrast(
    day(page, "15").locator(".calendar-marker-dot"),
    "backgroundColor",
    day(page, "15"),
  );
  ratios["own row"] = await contrast(
    row(page, own),
    "borderInlineStartColor",
    row(page, own),
  );
  await otherRow.hover();
  ratios["hovered other row"] = await contrast(
    otherRow,
    "borderInlineStartColor",
    otherRow,
  );
  ratios["other card"] = await contrast(
    card(page, hotel),
    "borderInlineStartColor",
    card(page, hotel),
  );
  expect(
    await card(page, hotel).evaluate(
      (node) => getComputedStyle(node).borderInlineStartColor,
    ),
  ).toBe(
    await otherRow.evaluate(
      (node) => getComputedStyle(node).borderInlineStartColor,
    ),
  );
  for (const [state, ratio] of Object.entries(ratios))
    expect(ratio, state).toBeGreaterThanOrEqual(3);

  const text = {
    count: await contrast(mixed.locator(".calendar-marker"), "color", mixed),
    assignee: await contrast(
      otherRow.getByTitle(longName, { exact: true }),
      "color",
      otherRow,
    ),
    today: await contrast(mixed.locator("span").first(), "color", mixed),
    status: await contrast(
      row(page, own).getByText("В работе", { exact: true }),
      "color",
      row(page, own),
    ),
  };
  for (const [label, ratio] of Object.entries(text))
    expect(ratio, label).toBeGreaterThanOrEqual(4.5);
  const scheme = await page
    .locator("html")
    .evaluate((node) => getComputedStyle(node).colorScheme);
  await test.info().attach(`contrast-${scheme}.json`, {
    body: JSON.stringify({ indicators: ratios, text }, null, 2),
    contentType: "application/json",
  });
}

test("desktop and mobile show ownership in the tree, day markers and cards in both themes", async ({
  page,
}) => {
  const browserErrors: string[] = [];
  page.on("pageerror", (error) => browserErrors.push(error.name));
  page.on("console", (message) => {
    if (message.type() === "error") browserErrors.push(message.type());
  });
  await page.clock.setFixedTime(new Date("2027-06-17T10:00:00Z"));
  await page.emulateMedia({ colorScheme: "dark" });
  await signIn(page, "calendar");
  await scope(page, "Все");
  await tree(page)
    .getByRole("button", { name: `Развернуть: ${project}` })
    .click();
  await expect(card(page, hotel)).toBeVisible();
  await capture(page, "desktop-all-dark");
  if (!before) {
    await expect(row(page, project)).toHaveAttribute("data-ownership", "other");
    await expect(row(page, project)).toContainText(longName);
    await expect(row(page, own)).toHaveAttribute("data-ownership", "mine");
    await expect(row(page, own)).toContainText("В работе");
    await expect(row(page, assigned)).toHaveAttribute("data-ownership", "mine");
    await expect(row(page, assigned)).not.toContainText("Мария");
    await expect(row(page, assigned)).toContainText("Готова");
    await expect(row(page, unassigned)).toContainText("Не назначен");
    await expect(card(page, hotel)).toContainText("Алексей");
    await expect(card(page, own)).not.toContainText("Мария");
    await expect(day(page, "15")).toHaveAccessibleName(/мои/);
    await expect(day(page, "16")).toHaveAccessibleName(/других/);
    await expect(day(page, "17")).toHaveAccessibleName(/мои.*других/);
    await expect(day(page, "18").locator("[data-ownership]")).toHaveCount(0);
    await expect(day(page, "17").locator("[data-ownership]")).toHaveCount(2);
    await expect(day(page, "17")).toHaveAttribute("aria-current", "date");
    await expect(day(page, "17").locator("..")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await checkPalette(page);
    await page.keyboard.press("Tab");
    await day(page, "17").focus();
    await expect(day(page, "17")).toBeFocused();
    await expect(day(page, "17")).toHaveCSS("outline-style", "solid");
    await row(page, project)
      .getByRole("button", { name: new RegExp("^" + project) })
      .click();
    await expect(
      page.getByRole("dialog", { name: project, exact: true }),
    ).toBeVisible();
    const selectedRow = page.locator('.task-row[data-selected="true"]');
    await expect(selectedRow).toContainText(project);
    await expect(selectedRow).toHaveAttribute("data-ownership", "other");
    expect(
      await contrast(selectedRow, "borderInlineStartColor", selectedRow),
    ).toBeGreaterThanOrEqual(3);
    await page.getByRole("button", { name: "Закрыть задачу" }).click();
  }
  await scope(page, "Мои");
  await expect(row(page, project)).toContainText("Ветка");
  await expect(card(page, hotel)).toHaveCount(0);
  if (!before) {
    await expect(row(page, project)).toHaveAttribute("data-ownership", "other");
    await expect(row(page, project)).toContainText(longName);
    await expect(day(page, "17").locator("[data-ownership]")).toHaveCount(1);
  }
  await capture(page, "desktop-my-dark");
  await scope(page, "Все");
  await page.emulateMedia({ colorScheme: "light" });
  await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
  await expect(card(page, hotel)).toBeVisible();
  await capture(page, "desktop-all-light");
  if (!before) await checkPalette(page);
  await checkOverflow(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await row(page, project).scrollIntoViewIfNeeded();
  await capture(page, "mobile-tree-light");
  if (!before)
    await expect(
      row(page, project).getByTitle(longName, { exact: true }),
    ).toBeVisible();
  await checkOverflow(page);
  await switchTab(page, "Календарь");
  await expect(card(page, hotel)).toBeVisible();
  await capture(page, "mobile-calendar-light");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveClass(/\bdark\b/);
  await capture(page, "mobile-calendar-dark");
  await day(page, "16").click();
  if (!before) {
    await expect(card(page, project)).toContainText(longName);
    await expect(card(page, unassigned)).toContainText("Не назначен");
  }
  await checkOverflow(page);
  expect(browserErrors).toEqual([]);
});

test("reassignment, clearing and an account change update the same task and event", async ({
  page,
}) => {
  test.skip(before, "The baseline captures are read-only");
  await page.clock.setFixedTime(new Date("2027-06-17T10:00:00Z"));
  await signIn(page, "calendar");
  await scope(page, "Все");
  const expand = () =>
    tree(page)
      .getByRole("button", { name: `Развернуть: ${project}` })
      .click();
  await expand();
  const close = () =>
    page.getByRole("button", { name: "Закрыть задачу" }).click();
  const setAssignee = async (name: string) => {
    await row(page, own)
      .getByRole("button", { name: new RegExp("^" + own) })
      .click();
    await page.getByRole("button", { name: "Изменить" }).click();
    await page.getByLabel("Ответственный", { exact: true }).click();
    await page.getByRole("menuitemradio", { name, exact: true }).click();
    await page.getByRole("button", { name: "Сохранить", exact: true }).click();
    await expect(
      page.getByRole("dialog", { name: own, exact: true }),
    ).toBeVisible();
    await close();
  };
  await expect(card(page, own)).toHaveAttribute("data-ownership", "mine");
  await setAssignee("Алексей");
  await expect(card(page, own)).toHaveAttribute("data-ownership", "other");
  await expect(card(page, own)).toContainText("Алексей");
  await expect(row(page, own)).toHaveAttribute("data-ownership", "other");
  await expect(row(page, own)).toContainText("В работе");
  await setAssignee("Без ответственного");
  await expect(card(page, own)).toHaveAttribute("data-ownership", "mine");
  await expect(card(page, own)).not.toContainText("Алексей");
  await expect(row(page, own)).toHaveAttribute("data-ownership", "mine");

  await signIn(page, "calendar-other");
  await scope(page, "Все");
  await expand();
  await expect(card(page, own)).toHaveAttribute("data-ownership", "other");
  await expect(card(page, own)).toContainText("Не назначен");
  await expect(row(page, own)).toHaveAttribute("data-ownership", "other");
  await expect(card(page, hotel)).toHaveAttribute("data-ownership", "mine");
  await expect(card(page, hotel)).not.toContainText("Алексей");
  await expect(row(page, hotel)).toHaveAttribute("data-ownership", "mine");
});
