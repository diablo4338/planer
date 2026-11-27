import { workspaceGet } from "./workspace-api";
import {
  expect,
  test,
  type BrowserContext,
  type Page,
  type Route,
} from "@playwright/test";
import { resolve } from "node:path";
import type {
  CalendarEvent,
  CurrentUser,
  TaskDetails,
  TreeTask,
} from "../../src/api/generated/models";

const sessions = JSON.parse(process.env.STAGE3_SESSIONS ?? "{}") as Record<
  string,
  string
>;
const origin = process.env.PLAYWRIGHT_BASE_URL!;
const shots = resolve(
  process.env.STAGE5_SCREENSHOTS ??
    "../.verification/browser/calendar/screenshots",
);
const November = "Ноябрь 2026 г.";
const December = "Декабрь 2026 г.";
const January = "Январь 2027 г.";
const deep = "Глубокое событие";
const otherEvent = "Альтернативная встреча";
const completed = "Завершённое событие";
const structural = "Закрытая ветка календаря";
test.skip(!sessions.calendar, "Run through the isolated Stage 5 stack");
test.use({ timezoneId: "America/Los_Angeles", actionTimeout: 8000 });

const calendar = (page: Page) =>
  page.getByRole("complementary", { name: "Календарь" });
const chooser = (page: Page) =>
  page.getByRole("dialog", { name: "Перейти к событию" });
const guard = (page: Page) =>
  page.getByRole("dialog", { name: "Несохранённые изменения" });
const tree = (page: Page) =>
  page.getByRole("region", { name: "Проекты и задачи" });
const editor = (page: Page) =>
  page
    .getByRole("dialog")
    .filter({ has: page.getByRole("button", { name: "Закрыть форму" }) });
const titleField = (page: Page) => editor(page).getByLabel(/^Название/);
const eventButton = (region: ReturnType<typeof calendar>, title: string) =>
  region.getByRole("button", { name: new RegExp(title) });
const dayButton = (page: Page, date: string) =>
  calendar(page).locator(`[data-day="${date}"] button`);
const details = (page: Page, title: string) =>
  page.getByRole("dialog", { name: title, exact: true });

async function cookie(context: BrowserContext, key: string) {
  await context.addCookies([
    {
      name: "family_plan_session",
      value: sessions[key]!,
      url: origin,
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
}

async function enter(page: Page, token = "calendar") {
  await cookie(page.context(), token);
  await page.emulateMedia({ colorScheme: "dark" });
  // Berlin is already on the 26th while the browser's local date is the 25th.
  await page.clock.setFixedTime(new Date("2026-11-25T23:30:00Z"));
  await page.goto("/");
  await expect(
    page.getByRole("button", { name: "Профиль и настройки" }),
  ).toBeVisible();
}

async function shot(page: Page, name: string) {
  await page.mouse.move(3, 3);
  await page.screenshot({
    path: resolve(shots, name + ".png"),
    animations: "disabled",
  });
}

async function closeDetails(page: Page) {
  await page.getByRole("button", { name: "Закрыть задачу" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
}

async function selectTab(page: Page, name: "Задачи" | "Календарь") {
  await page
    .getByRole("navigation", { name: "Разделы" })
    .getByRole("button", { name })
    .click();
}

async function findTask(page: Page, title: string) {
  const response = await workspaceGet(page, "/api/tasks?scope=all");
  expect(response.status()).toBe(200);
  const all = (await response.json()) as TreeTask[];
  const task = all.find((row) => row.title === title);
  expect(task, title).toBeDefined();
  return task!;
}

async function taskDetails(page: Page, title: string) {
  const task = await findTask(page, title);
  const response = await workspaceGet(page, `/api/tasks/${task.id}`);
  expect(response.status()).toBe(200);
  return (await response.json()) as TaskDetails;
}

async function change(page: Page, id: string, data: Record<string, unknown>) {
  const user = (await (
    await page.request.get("/api/users/me")
  ).json()) as CurrentUser;
  return page.request.patch(`/api/tasks/${id}`, {
    headers: { Origin: origin, "X-CSRF-Token": user.csrf_token },
    data,
  });
}

async function editOpenTask(page: Page) {
  await page.getByRole("button", { name: "Изменить" }).click();
  await expect(titleField(page)).toBeVisible();
}

async function createDraft(page: Page, name: string) {
  await page.getByRole("button", { name: "Создать задачу" }).click();
  await titleField(page).fill(name);
}

async function chooseDate(page: Page, date: string) {
  await editor(page).getByRole("button", { name: "Дата", exact: true }).click();
  await editor(page).getByLabel("Введите дату события").fill(date);
  await editor(page).getByRole("button", { name: "Дата", exact: true }).click();
}

const save = (page: Page) =>
  editor(page).getByRole("button", { name: "Сохранить", exact: true }).click();
const next = (page: Page) =>
  calendar(page).getByRole("button", { name: "Следующий месяц" }).click();
const prev = (page: Page) =>
  calendar(page).getByRole("button", { name: "Предыдущий месяц" }).click();
const today = (page: Page) =>
  calendar(page).getByRole("button", { name: "Сегодня", exact: true }).click();

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolveGate) => {
    release = resolveGate;
  });
  return { wait, release };
}

test("Berlin civil today, authoritative ordering and scopes across widths and themes", async ({
  page,
}) => {
  const errors: string[] = [];
  const ranges: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("response", (response) => {
    if (response.status() >= 400) errors.push(new URL(response.url()).pathname);
  });
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (response.ok() && url.pathname === "/api/events")
      ranges.push(
        `${url.searchParams.get("from")}/${url.searchParams.get("to")}/${url.searchParams.get("scope")}`,
      );
  });
  await enter(page);
  await expect(
    calendar(page).getByRole("heading", { name: November }),
  ).toBeVisible();
  await expect(dayButton(page, "2026-11-26")).toHaveAttribute(
    "aria-current",
    "date",
  );
  await expect(dayButton(page, "2026-11-26")).toHaveAccessibleName(
    /Сегодня.*выбрано.*событи/,
  );
  await expect(calendar(page).getByRole("columnheader").first()).toHaveText(
    "пн",
  );
  await expect(eventButton(calendar(page), completed)).toContainText(
    "Весь день",
  );
  await expect(eventButton(calendar(page), completed)).toContainText("Готова");
  await expect(eventButton(calendar(page), deep)).toContainText("10:00");
  await expect(eventButton(calendar(page), deep)).toContainText("В работе");
  await expect(eventButton(calendar(page), structural)).toHaveCount(0);
  await expect(
    tree(page).getByRole("button", { name: new RegExp(`^${structural}`) }),
  ).toBeVisible();
  const response = await workspaceGet(
    page,
    "/api/events?from=2026-11-26&to=2026-11-27&scope=my",
  );
  expect(response.status()).toBe(200);
  const expected = ((await response.json()) as CalendarEvent[]).map(
    (event) => event.title,
  );
  expect(
    await calendar(page).locator(".calendar-event-title").allTextContents(),
  ).toEqual(expected);
  expect(ranges).toEqual(["2026-11-01/2026-12-01/my"]);
  await shot(page, "desktop-calendar");
  await shot(page, "completed-events");
  await page.getByRole("button", { name: "Все", exact: true }).click();
  await expect(eventButton(calendar(page), structural)).toBeVisible();
  await expect(dayButton(page, "2026-11-26")).toHaveAccessibleName(/выбрано/);
  await shot(page, "desktop-multiple-events");

  await next(page);
  await expect(
    calendar(page).getByRole("heading", { name: December }),
  ).toBeVisible();
  await expect(
    calendar(page).getByRole("heading", { name: "26 декабря" }),
  ).toBeVisible();
  await expect(eventButton(calendar(page), deep)).toHaveCount(0);
  await expect(
    calendar(page).getByText("На этот день событий нет."),
  ).toBeVisible();
  await shot(page, "empty-day");
  await dayButton(page, "2026-12-31").click();
  await expect(eventButton(calendar(page), "Задача в декабре")).toBeVisible();
  await next(page);
  await expect(
    calendar(page).getByRole("heading", { name: January }),
  ).toBeVisible();
  await expect(
    calendar(page).getByRole("heading", { name: "31 января" }),
  ).toBeVisible();
  await prev(page);
  await expect(
    calendar(page).getByRole("heading", { name: "31 декабря" }),
  ).toBeVisible();
  await today(page);
  await expect(eventButton(calendar(page), deep)).toBeVisible();
  await page.clock.setFixedTime(new Date("2026-11-26T23:30:00Z"));
  await today(page);
  await expect(dayButton(page, "2026-11-27")).toHaveAttribute(
    "aria-current",
    "date",
  );
  await dayButton(page, "2026-11-26").click();
  await dayButton(page, "2026-11-26").focus();
  await page.keyboard.press("ArrowRight");
  await expect(dayButton(page, "2026-11-27")).toBeFocused();

  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const width of [360, 390, 768, 1280, 1440, 1920]) {
      await page.setViewportSize({ width, height: width < 1024 ? 844 : 900 });
      if (width < 1024) await selectTab(page, "Календарь");
      await expect(calendar(page).getByRole("grid")).toBeVisible();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);
      if (width === 390) {
        await shot(page, `mobile-calendar-${scheme}`);
        if (scheme === "dark") await shot(page, "mobile-multiple-events");
      }
      if (width === 1440 && scheme === "light")
        await shot(page, "desktop-calendar-light");
    }
  }
  expect(errors).toEqual([]);
});

test("event reveal expands the entire path on desktop and mobile and preserves other branches", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const scroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (options) {
      if (this.id.startsWith("task-row-"))
        this.setAttribute("data-scrolled", "true");
      scroll.call(this, options);
    };
  });
  await enter(page);
  await tree(page)
    .getByRole("button", { name: "Развернуть: Велосипед" })
    .click();
  const target = await findTask(page, deep);
  const row = page.locator(`#task-row-${target.id}`);
  await eventButton(calendar(page), deep).click();
  await expect(details(page, deep)).toBeVisible();
  await expect(row).toHaveAttribute("data-scrolled", "true");
  await expect(row.locator(".task-row")).toHaveAttribute(
    "data-selected",
    "true",
  );
  await expect(row.locator(".task-row")).toHaveAttribute(
    "data-revealed",
    "true",
  );
  await expect(
    details(page, deep).getByRole("navigation", { name: "Путь к задаче" }),
  ).toContainText("Раздел календаря 6");
  await shot(page, "desktop-event-reveal");
  await shot(page, "desktop-calendar-details");
  await closeDetails(page);
  await expect(
    tree(page).getByRole("button", { name: "Свернуть: Велосипед" }),
  ).toBeVisible();
  await expect(
    tree(page).getByRole("button", { name: /^Глубокое событие/ }),
  ).toBeFocused();
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(
    deep,
  );

  await page.setViewportSize({ width: 390, height: 844 });
  await selectTab(page, "Календарь");
  await eventButton(calendar(page), completed).click();
  await expect(
    details(page, completed).getByRole("heading", { name: "Описание" }),
  ).toBeVisible();
  await shot(page, "mobile-event-reveal");
  await closeDetails(page);
  const mobileTarget = tree(page).getByRole("button", {
    name: /^Завершённое событие/,
  });
  await expect(mobileTarget).toBeFocused();
  await expect
    .poll(async () => {
      const rowBox = await mobileTarget.boundingBox();
      const navBox = await page
        .getByRole("navigation", { name: "Разделы" })
        .boundingBox();
      return !!rowBox && !!navBox && rowBox.y + rowBox.height <= navBox.y;
    })
    .toBe(true);
  await shot(page, "mobile-task-reveal");
  await expect(
    page
      .getByRole("navigation", { name: "Разделы" })
      .getByRole("button", { name: "Задачи" }),
  ).toHaveAttribute("aria-current", "page");
  await selectTab(page, "Календарь");
  await expect(
    calendar(page).getByRole("heading", { name: "26 ноября" }),
  ).toBeVisible();
});

test("create and edit events refresh cached dates and statuses through actual task writes", async ({
  page,
}) => {
  await enter(page);
  await createDraft(page, "Календарь изменения");
  await save(page);
  await expect(details(page, "Календарь изменения")).toBeVisible();
  expect(
    (await taskDetails(page, "Календарь изменения")).event_date,
  ).toBeNull();
  await editOpenTask(page);
  await chooseDate(page, "2026-11-26");
  await editor(page).getByLabel("Время (необязательно)").fill("10:45");
  await editor(page)
    .getByLabel("Описание события")
    .fill("Изначальное описание");
  await save(page);
  await expect(details(page, "Календарь изменения")).toBeVisible();
  await closeDetails(page);
  const button = eventButton(calendar(page), "Календарь изменения");
  await expect(button).toContainText("10:45");
  await expect(button).toContainText("Изначальное описание");
  await button.click();
  await details(page, "Календарь изменения")
    .getByRole("button", { name: "Готова", exact: true })
    .click();
  await expect(
    details(page, "Календарь изменения").locator('[data-status="done"]'),
  ).toBeVisible();
  await closeDetails(page);
  await expect(button).toContainText("Готова");

  // Prime the next year's cached range before moving the event.
  await next(page);
  await next(page);
  await expect(
    calendar(page).getByText("В этом месяце нет событий."),
  ).toBeVisible();
  await today(page);
  await button.click();
  await editOpenTask(page);
  await titleField(page).fill("Календарь перемещён");
  await chooseDate(page, "2027-01-01");
  await editor(page).getByLabel("Время (необязательно)").fill("13:00");
  await editor(page).getByLabel("Описание события").fill("В новом году");
  await editor(page)
    .getByRole("button", { name: "Родительская задача" })
    .click();
  await editor(page).getByRole("searchbox").fill("Велосипед");
  await editor(page)
    .getByRole("button", { name: "Велосипед", exact: true })
    .click();
  await save(page);
  await expect(details(page, "Календарь перемещён")).toBeVisible();
  await closeDetails(page);
  await expect(button).toHaveCount(0);
  await next(page);
  await next(page);
  await dayButton(page, "2027-01-01").click();
  const moved = eventButton(calendar(page), "Календарь перемещён");
  await expect(moved).toContainText("13:00");
  await expect(moved).toContainText("В новом году");
  await expect(moved).toContainText("Велосипед");
  const persisted = await taskDetails(page, "Календарь перемещён");
  expect(persisted).toMatchObject({
    event_date: "2027-01-01",
    event_time: "13:00:00",
    status: "done",
    parent_id: (await findTask(page, "Велосипед")).id,
  });
  await moved.click();
  await expect(
    details(page, "Календарь перемещён").getByRole("navigation", {
      name: "Путь к задаче",
    }),
  ).toContainText("Велосипед");
  await editOpenTask(page);
  await editor(page)
    .getByRole("button", { name: "Удалить дату события" })
    .click();
  await save(page);
  await expect(details(page, "Календарь перемещён")).toBeVisible();
  await closeDetails(page);
  await expect(moved).toHaveCount(0);
  expect(await taskDetails(page, "Календарь перемещён")).toMatchObject({
    event_date: null,
    event_time: null,
    event_description: null,
    status: "done",
  });
});

test("creating a dated task and reassignment update both cached scopes", async ({
  page,
}) => {
  await enter(page);
  await page.getByRole("button", { name: "Все", exact: true }).click();
  await expect(eventButton(calendar(page), structural)).toBeVisible();
  await page.getByRole("button", { name: "Мои", exact: true }).click();
  await createDraft(page, "Назначаемое событие");
  await chooseDate(page, "2026-11-26");
  await save(page);
  await expect(details(page, "Назначаемое событие")).toBeVisible();
  await closeDetails(page);
  await expect(
    eventButton(calendar(page), "Назначаемое событие"),
  ).toBeVisible();
  await eventButton(calendar(page), "Назначаемое событие").click();
  await editOpenTask(page);
  await editor(page).getByRole("button", { name: "Ответственный" }).click();
  await page
    .getByRole("menuitemradio", { name: "Алексей", exact: true })
    .click();
  await save(page);
  await expect(
    page.getByText(/Назначаемое событие.*вне текущего фильтра/),
  ).toBeVisible();
  await expect(eventButton(calendar(page), "Назначаемое событие")).toHaveCount(
    0,
  );
  await page.getByRole("button", { name: "Все", exact: true }).click();
  await expect(
    eventButton(calendar(page), "Назначаемое событие"),
  ).toBeVisible();
  const persisted = await taskDetails(page, "Назначаемое событие");
  expect(persisted.assignee_id).toBe(
    (await taskDetails(page, "Позвонить в Kita")).author_id,
  );
  expect(persisted.event_date).toBe("2026-11-26");
});

test("calendar browsing preserves the draft and event selection runs the shared guard", async ({
  page,
}) => {
  await enter(page);
  await createDraft(page, "Сохранить перед переходом");
  await editor(page).getByRole("button", { name: "Открыть календарь" }).click();
  await expect(chooser(page)).toBeVisible();
  await shot(page, "desktop-editor-calendar");
  await page.keyboard.press("Escape");
  await expect(
    editor(page).getByRole("button", { name: "Открыть календарь" }),
  ).toBeFocused();
  await editor(page).getByRole("button", { name: "Открыть календарь" }).click();
  await chooser(page).getByRole("button", { name: "Следующий месяц" }).click();
  await expect(
    chooser(page).getByRole("heading", { name: December }),
  ).toBeVisible();
  await chooser(page).getByRole("button", { name: "Сегодня" }).click();
  await eventButton(chooser(page), deep).click();
  await expect(guard(page)).toBeVisible();
  await shot(page, "calendar-dirty-confirmation");
  await guard(page)
    .getByRole("button", { name: "Продолжить редактирование" })
    .click();
  await expect(titleField(page)).toHaveValue("Сохранить перед переходом");
  await editor(page).getByRole("button", { name: "Открыть календарь" }).click();
  await eventButton(chooser(page), deep).click();
  await guard(page)
    .getByRole("button", { name: "Сохранить и продолжить" })
    .click();
  await expect(details(page, deep)).toBeVisible();
  expect((await taskDetails(page, "Сохранить перед переходом")).version).toBe(
    1,
  );
  await closeDetails(page);

  await page.setViewportSize({ width: 390, height: 844 });
  await createDraft(page, "Отменяемый черновик календаря");
  await editor(page).getByRole("button", { name: "Открыть календарь" }).click();
  await eventButton(chooser(page), otherEvent).click();
  await guard(page)
    .getByRole("button", { name: "Отбросить изменения" })
    .click();
  await expect(details(page, otherEvent)).toBeVisible();
  const tasks = (await (
    await workspaceGet(page, "/api/tasks?scope=all")
  ).json()) as TreeTask[];
  expect(
    tasks.some((row) => row.title === "Отменяемый черновик календаря"),
  ).toBe(false);
});

test("an actual version conflict prevents a guarded event reveal and retains the draft", async ({
  page,
  browser,
}) => {
  await enter(page);
  await eventButton(calendar(page), deep).click();
  await expect(details(page, deep)).toBeVisible();
  const task = await taskDetails(page, deep);
  await editOpenTask(page);
  await titleField(page).fill("Конфликтный черновик календаря");
  const context = await browser.newContext({ baseURL: origin });
  try {
    await cookie(context, "calendar-next");
    const other = await context.newPage();
    const updated = await change(other, task.id, {
      expected_version: task.version,
      description: "Актуальная версия",
    });
    expect(updated.status()).toBe(200);
    await editor(page)
      .getByRole("button", { name: "Открыть календарь" })
      .click();
    await eventButton(chooser(page), completed).click();
    await guard(page)
      .getByRole("button", { name: "Сохранить и продолжить" })
      .click();
    await expect(editor(page).getByRole("alert")).toContainText(
      "Задачу изменили",
    );
    await expect(titleField(page)).toHaveValue(
      "Конфликтный черновик календаря",
    );
    await expect(details(page, completed)).toHaveCount(0);
    expect((await taskDetails(page, deep)).description).toBe(
      "Актуальная версия",
    );
  } finally {
    await context.close();
  }
});

test("rapid reveals and a month change ignore delayed ancestors", async ({
  page,
}) => {
  await enter(page);
  const slowTask = await findTask(page, deep);
  const pending = gate();
  const arrived = gate();
  const url = `**/api/tasks/${slowTask.id}/ancestors`;
  const block = async (route: Route) => {
    arrived.release();
    await pending.wait;
    await route.continue();
  };
  await page.route(url, block);
  try {
    await eventButton(calendar(page), deep).click();
    await arrived.wait;
    await expect(calendar(page).getByText("Ищем задачу…")).toBeVisible();
    await eventButton(calendar(page), otherEvent).click();
    await expect(details(page, otherEvent)).toBeVisible();
    const late = page.waitForResponse(url);
    pending.release();
    await late;
    await expect(details(page, otherEvent)).toBeVisible();
    await expect(details(page, deep)).toHaveCount(0);
  } finally {
    pending.release();
    await page.unroute(url, block);
  }
  await closeDetails(page);
  const secondPending = gate();
  const secondArrived = gate();
  const secondBlock = async (route: Route) => {
    secondArrived.release();
    await secondPending.wait;
    await route.continue();
  };
  await page.route(url, secondBlock);
  try {
    await eventButton(calendar(page), deep).click();
    await secondArrived.wait;
    await next(page);
    const late = page.waitForResponse(url);
    secondPending.release();
    await late;
    await expect(
      calendar(page).getByRole("heading", { name: December }),
    ).toBeVisible();
    await expect(details(page, deep)).toHaveCount(0);
  } finally {
    secondPending.release();
  }
});

test("a move between the two reveal reads is recovered from fresh snapshots", async ({
  page,
}) => {
  await enter(page);
  const task = await taskDetails(page, deep);
  const bike = await findTask(page, "Велосипед");
  const arrival = gate();
  const pending = gate();
  const url = `**/api/tasks/${task.id}/ancestors`;
  let checks = 0;
  const hold = async (route: Route) => {
    if (++checks === 1) {
      arrival.release();
      await pending.wait;
    }
    await route.continue();
  };
  await page.route(url, hold);
  try {
    const initial = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/tasks" &&
        response.request().method() === "GET",
    );
    await eventButton(calendar(page), deep).click();
    await arrival.wait;
    await initial;
    expect(
      (
        await change(page, task.id, {
          expected_version: task.version,
          parent_id: bike.id,
        })
      ).status(),
    ).toBe(200);
    pending.release();
    await expect(
      details(page, deep).getByRole("navigation", { name: "Путь к задаче" }),
    ).toContainText("Велосипед");
    expect(checks).toBeGreaterThanOrEqual(2);
  } finally {
    pending.release();
    await page.unroute(url, hold);
  }
});

test("calendar network failures retry, and a delayed reveal cannot reopen after logout", async ({
  page,
  context,
}) => {
  let fail = true;
  await page.route("**/api/events?*", (route) =>
    fail ? route.abort("failed") : route.continue(),
  );
  await enter(page, "calendar-retire");
  await expect(calendar(page).getByRole("alert")).toBeVisible();
  fail = false;
  await calendar(page).getByRole("button", { name: "Повторить" }).click();
  await expect(eventButton(calendar(page), deep)).toBeVisible();

  const task = await findTask(page, deep);
  const waiting = gate();
  const arrived = gate();
  const url = `**/api/tasks/${task.id}/ancestors`;
  await page.route(url, async (route) => {
    const response = await route.fetch();
    arrived.release();
    await waiting.wait;
    // The retired query may already have aborted its browser request.
    await route.fulfill({ response }).catch(() => {});
  });
  try {
    await eventButton(calendar(page), deep).click();
    await arrived.wait;
    const second = await context.newPage();
    await second.goto("/");
    await second.getByRole("button", { name: "Профиль и настройки" }).click();
    await second.getByRole("menuitem", { name: "Выйти" }).click();
    await expect(
      page.getByRole("link", { name: "Войти через Google" }),
    ).toBeVisible();
    await cookie(context, "calendar-other");
    await second.reload();
    await expect(
      page.getByRole("button", { name: "Профиль и настройки" }),
    ).toHaveText("А");
    waiting.release();
    await expect(details(page, deep)).toHaveCount(0);
    await expect(eventButton(calendar(page), deep)).toHaveCount(0);
  } finally {
    waiting.release();
  }
});
