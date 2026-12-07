import { workspaceGet } from "./workspace-api";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import type {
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
  process.env.TASK_EDITOR_SCREENSHOTS ??
    "../.verification/browser/editor/screenshots",
);
test.skip(!sessions["edit-a"], "Run the isolated Stage 4 browser runner");
test.use({ actionTimeout: 8000 });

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
async function setup(
  page: Page,
  account = "edit-a",
  scope: "Мои" | "Все" = "Все",
) {
  await cookie(page.context(), account);
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/");
  await page.getByRole("button", { name: scope, exact: true }).click();
}
const dialog = (page: Page) =>
  page
    .getByRole("dialog")
    .filter({ has: page.getByRole("button", { name: "Закрыть форму" }) });
const field = (page: Page, label: string | RegExp) =>
  dialog(page).getByLabel(label, { exact: typeof label === "string" });
const formTitle = (page: Page) => field(page, /^Название/);
const save = (page: Page) =>
  dialog(page).getByRole("button", { name: "Сохранить", exact: true }).click();
const taskRow = (page: Page, title: string) =>
  page.getByRole("button", { name: new RegExp(`^${title}`) });
async function shot(page: Page, name: string) {
  await page.mouse.move(3, 3);
  await page.screenshot({
    path: resolve(shots, name + ".png"),
    animations: "disabled",
  });
}
async function create(page: Page, title: string) {
  await page.getByRole("button", { name: "Создать задачу" }).click();
  await formTitle(page).fill(title);
}
async function task(page: Page, title: string): Promise<TaskDetails> {
  const tree = await workspaceGet(page, "/api/tasks?scope=all");
  expect(tree.status()).toBe(200);
  const list = (await tree.json()) as TreeTask[];
  const row = list.find((item) => item.title === title);
  expect(row, title).toBeDefined();
  const response = await workspaceGet(page, `/api/tasks/${row!.id}`);
  expect(response.status()).toBe(200);
  return (await response.json()) as TaskDetails;
}
async function detail(page: Page, title: string) {
  await taskRow(page, title).click();
  const panel = page.getByRole("dialog", { name: title, exact: true });
  await expect(
    panel.getByRole("button", { name: "Добавить подзадачу" }),
  ).toBeVisible();
  return panel;
}
async function savedDetail(page: Page, title: string) {
  await expect(
    page.getByRole("dialog", { name: title, exact: true }),
  ).toBeVisible();
}
async function edit(page: Page, title: string) {
  await detail(page, title);
  await page.getByRole("button", { name: "Изменить" }).click();
  await expect(formTitle(page)).toHaveValue(title);
}
async function closeDetail(page: Page) {
  await page.getByRole("button", { name: "Закрыть задачу" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
}
async function assign(page: Page, name: string) {
  await field(page, "Ответственный").click();
  await page.getByRole("menuitemradio", { name, exact: true }).click();
}
async function chooseParent(page: Page, title: string) {
  const search = page.getByRole("searchbox", {
    name: "Поиск по названию задачи",
  });
  if (!(await search.isVisible()))
    await field(page, "Родительская задача").click();
  await search.fill(title);
  await page.getByRole("button", { name: title, exact: true }).click();
}
async function date(page: Page, value: string) {
  await field(page, "Дата").click();
  await field(page, "Введите дату события").fill(value);
  await field(page, "Дата").click();
}
async function me(page: Page): Promise<CurrentUser> {
  return (await (
    await page.request.get("/api/users/me")
  ).json()) as CurrentUser;
}
async function change(page: Page, id: string, body: Record<string, unknown>) {
  return page.request.patch(`/api/tasks/${id}`, {
    headers: { "X-CSRF-Token": (await me(page)).csrf_token, Origin: origin },
    data: body,
  });
}
test("root, child and deep tasks persist with events, assignment and authoritative hierarchy", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error")
      errors.push(message.text() + " " + message.location().url);
  });
  page.on("response", (response) => {
    if (response.status() >= 400)
      errors.push(`${response.status()} ${new URL(response.url()).pathname}`);
  });
  await setup(page);
  await page.getByRole("button", { name: "Создать задачу" }).click();
  await expect(formTitle(page)).toBeFocused();
  await shot(page, "desktop-create-root");
  await save(page);
  await expect(dialog(page).getByRole("alert")).toContainText(
    "Введите название",
  );
  await shot(page, "validation-errors");
  await formTitle(page).fill("Проект Stage 4");
  await field(page, "Дата").click();
  await shot(page, "date-picker");
  await field(page, "Введите дату события").fill("2026-10-25");
  await field(page, "Дата").click();
  await save(page);
  await savedDetail(page, "Проект Stage 4");
  const root = await task(page, "Проект Stage 4");
  expect(root).toMatchObject({
    parent_id: null,
    assignee_id: null,
    event_date: "2026-10-25",
    event_time: null,
  });
  await page.getByRole("button", { name: "Добавить подзадачу" }).click();
  await expect(
    dialog(page).getByText(/Родительская задача — Проект Stage 4/),
  ).toBeVisible();
  await shot(page, "desktop-create-child");
  await formTitle(page).fill("Подзадача Stage 4");
  await field(page, "Ответственный").click();
  await shot(page, "assignee-picker");
  await page
    .getByRole("menuitemradio", { name: "Мария (я)", exact: true })
    .click();
  await date(page, "2027-03-28");
  await field(page, "Время (необязательно)").fill("14:30");
  await field(page, "Описание события").fill("Позвонить");
  await save(page);
  await savedDetail(page, "Подзадача Stage 4");
  const child = await task(page, "Подзадача Stage 4");
  expect(child).toMatchObject({
    parent_id: root.id,
    assignee_id: (await me(page)).id,
    event_date: "2027-03-28",
    event_time: "14:30:00",
    event_description: "Позвонить",
  });
  await page.getByRole("button", { name: "Добавить подзадачу" }).click();
  await formTitle(page).fill("Глубокая Stage 4");
  await save(page);
  await savedDetail(page, "Глубокая Stage 4");
  expect((await task(page, "Глубокая Stage 4")).parent_id).toBe(child.id);
  await closeDetail(page);

  await edit(page, "Подзадача Stage 4");
  await shot(page, "desktop-full-edit");
  await field(page, "Родительская задача").click();
  await page.getByRole("searchbox").fill("Stage 4");
  await expect(
    dialog(page).getByRole("button", {
      name: "Глубокая Stage 4",
      exact: false,
    }),
  ).toHaveCount(0);
  await expect(
    dialog(page).getByRole("button", { name: "Проект Stage 4", exact: true }),
  ).toBeVisible();
  await shot(page, "parent-picker");
  await chooseParent(page, "Велосипед");
  await formTitle(page).fill("Подзадача перемещена");
  await field(page, "Описание задачи").fill("Текст после изменения");
  await page.getByRole("button", { name: "Удалить дату события" }).click();
  await expect(
    dialog(page).getByText(/время и описание события будут удалены/),
  ).toBeVisible();
  await assign(page, "Без ответственного");
  await save(page);
  await savedDetail(page, "Подзадача перемещена");
  const moved = await task(page, "Подзадача перемещена");
  expect(moved).toMatchObject({
    parent_id: (await task(page, "Велосипед")).id,
    description: "Текст после изменения",
    assignee_id: null,
    event_date: null,
    event_time: null,
    event_description: null,
    version: child.version + 1,
  });
  await page.getByRole("button", { name: "Изменить" }).click();
  await field(page, "Родительская задача").click();
  await dialog(page)
    .getByRole("button", { name: "Без родителя", exact: true })
    .click();
  await save(page);
  await savedDetail(page, "Подзадача перемещена");
  expect((await task(page, "Подзадача перемещена")).parent_id).toBeNull();
  expect(errors).toEqual([]);
});

test("MY scope stays authoritative and assignment-only edits never add content fields", async ({
  page,
}) => {
  await setup(page, "edit-a", "Мои");
  await create(page, "За пределами Мои");
  await assign(page, "Алексей");
  await save(page);
  await expect(
    page.getByText(/За пределами Мои.*вне текущего фильтра/),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Мои", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(taskRow(page, "За пределами Мои")).toHaveCount(0);
  await page.getByRole("button", { name: "Показать во всех задачах" }).click();
  await savedDetail(page, "За пределами Мои");
  const original = await task(page, "За пределами Мои");
  const forbidden = await change(page, original.id, {
    expected_version: original.version,
    title: "Запрещено",
    assignee_id: (await me(page)).id,
  });
  expect(forbidden.status()).toBe(403);
  expect((await task(page, "За пределами Мои")).version).toBe(original.version);

  await page.getByRole("button", { name: "Изменить" }).click();
  await expect(dialog(page)).toHaveAccessibleName("Назначение ответственного");
  await expect(formTitle(page)).toHaveAttribute("readonly", "");
  await shot(page, "desktop-assignment-only");
  await assign(page, "Мария (я)");
  await expect(formTitle(page)).toHaveAttribute("readonly", "");
  const patchRequest = page.waitForRequest(
    (request) => request.method() === "PATCH",
  );
  await save(page);
  expect((await patchRequest).postDataJSON()).toEqual({
    expected_version: original.version,
    assignee_id: (await me(page)).id,
  });
  await savedDetail(page, "За пределами Мои");
  await closeDetail(page);
  await page.getByRole("button", { name: "Мои", exact: true }).click();
  await edit(page, "За пределами Мои");
  await assign(page, "Алексей");
  await save(page);
  await expect(
    page.getByText(/За пределами Мои.*вне текущего фильтра/),
  ).toBeVisible();
  await expect(taskRow(page, "За пределами Мои")).toHaveCount(0);
  expect((await task(page, "За пределами Мои")).version).toBe(
    original.version + 2,
  );
});

test("dirty navigation preserves, discards, or saves once through Back, Escape and backdrop", async ({
  page,
}) => {
  await setup(page);
  await create(page, "Черновик Stage 4");
  await page.goBack();
  const confirmation = page.getByRole("dialog", {
    name: "Несохранённые изменения",
  });
  await expect(confirmation).toBeVisible();
  await shot(page, "unsaved-confirmation");
  await confirmation
    .getByRole("button", { name: "Продолжить редактирование" })
    .click();
  await expect(formTitle(page)).toHaveValue("Черновик Stage 4");
  await page.keyboard.press("Escape");
  await expect(confirmation).toBeVisible();
  await confirmation
    .getByRole("button", { name: "Продолжить редактирование" })
    .click();
  await expect(confirmation).toHaveCount(0);
  await page
    .locator('[data-slot="dialog-overlay"]')
    .first()
    .click({ position: { x: 50, y: 300 } });
  await expect(confirmation).toBeVisible();
  const saved = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/tasks") &&
      response.request().method() === "POST",
  );
  await confirmation
    .getByRole("button", { name: "Сохранить и продолжить" })
    .click();
  expect((await saved).status()).toBe(200);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect((await task(page, "Черновик Stage 4")).version).toBe(1);

  await create(page, "Отброшенный черновик");
  await dialog(page).getByRole("button", { name: "Отмена" }).click();
  await confirmation
    .getByRole("button", { name: "Отбросить изменения" })
    .click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(
    (
      (await (
        await workspaceGet(page, "/api/tasks?scope=all")
      ).json()) as TreeTask[]
    ).some((row) => row.title === "Отброшенный черновик"),
  ).toBe(false);
});

test("an uncertain creation replays the exact UUID and payload after a real commit", async ({
  page,
}) => {
  await setup(page);
  await create(page, "Точная повторная попытка");
  const sent: unknown[] = [];
  await page.route("**/api/tasks", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    sent.push(route.request().postDataJSON());
    if (sent.length > 1) return route.continue();
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    await route.abort("failed");
  });
  await save(page);
  await expect(dialog(page).getByRole("alert")).toContainText(
    "Сервер мог сохранить задачу",
  );
  await expect(formTitle(page)).toBeDisabled();
  const committed = await task(page, "Точная повторная попытка");
  await dialog(page).getByRole("button", { name: "Повторить попытку" }).click();
  await savedDetail(page, "Точная повторная попытка");
  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual(sent[0]);
  const rows = (await (
    await workspaceGet(page, "/api/tasks?scope=all")
  ).json()) as TreeTask[];
  expect(
    rows.filter((row) => row.title === committed.title).map((row) => row.id),
  ).toEqual([committed.id]);
});

test("a committed change in a second session causes conflict and preserves the draft", async ({
  page,
  browser,
}) => {
  await setup(page);
  await create(page, "Конфликт Stage 4");
  await save(page);
  await savedDetail(page, "Конфликт Stage 4");
  const original = await task(page, "Конфликт Stage 4");
  await page.getByRole("button", { name: "Изменить" }).click();
  await formTitle(page).fill("Мой черновик");
  const secondContext = await browser.newContext({ baseURL: origin });
  try {
    await cookie(secondContext, "edit-a-next");
    const other = await secondContext.newPage();
    const changed = await change(other, original.id, {
      expected_version: original.version,
      description: "Новое описание с сервера",
    });
    expect(changed.status()).toBe(200);
    await save(page);
    await expect(dialog(page).getByRole("alert")).toContainText(
      "Задачу изменили",
    );
    await expect(formTitle(page)).toHaveValue("Мой черновик");
    await expect(
      dialog(page).getByText("Новое описание с сервера"),
    ).toBeVisible();
    await shot(page, "version-conflict");
    await dialog(page)
      .getByRole("button", { name: "Загрузить версию сервера…" })
      .click();
    const prompt = page.getByRole("dialog", { name: "Заменить черновик?" });
    await prompt
      .getByRole("button", { name: "Продолжить редактирование" })
      .click();
    await expect(formTitle(page)).toHaveValue("Мой черновик");
    await dialog(page)
      .getByRole("button", { name: "Загрузить версию сервера…" })
      .click();
    await prompt
      .getByRole("button", { name: "Заменить черновик", exact: true })
      .click();
    await expect(formTitle(page)).toHaveValue("Конфликт Stage 4");
    await expect(field(page, "Описание задачи")).toHaveValue(
      "Новое описание с сервера",
    );
    expect((await task(page, "Конфликт Stage 4")).version).toBe(
      original.version + 1,
    );
  } finally {
    await secondContext.close();
  }
});

test("reparenting to a newly invalid candidate is rejected without discarding the draft", async ({
  page,
}) => {
  await setup(page);
  await create(page, "Выбор цикла Stage 4");
  await save(page);
  await savedDetail(page, "Выбор цикла Stage 4");
  const edited = await task(page, "Выбор цикла Stage 4");
  const bicycle = await task(page, "Велосипед");
  await page.getByRole("button", { name: "Изменить" }).click();
  await chooseParent(page, "Велосипед");
  await field(page, "Описание задачи").fill("Сохранить черновик при цикле");
  const moved = await change(page, bicycle.id, {
    expected_version: bicycle.version,
    parent_id: edited.id,
  });
  expect(moved.status()).toBe(200);
  try {
    await save(page);
    await expect(dialog(page).getByRole("alert")).toContainText(
      "Проверьте родительскую задачу",
    );
    await expect(field(page, "Описание задачи")).toHaveValue(
      "Сохранить черновик при цикле",
    );
    expect((await task(page, edited.title)).parent_id).toBeNull();
  } finally {
    const rollback = await change(page, bicycle.id, {
      expected_version: bicycle.version + 1,
      parent_id: bicycle.parent_id,
    });
    expect(rollback.status()).toBe(200);
  }
});

test("revoking a selected assignee leaves a correctable draft", async ({
  page,
}) => {
  await setup(page);
  await create(page, "Назначение после отзыва");
  await assign(page, "Тестовый участник");
  // This account exists only in the disposable Compose project used by this suite.
  expect(origin).toBe("http://127.0.0.1:8082");
  execFileSync(
    "docker",
    [
      "compose",
      "-p",
      "family-plan-stage3-demo",
      "-f",
      "compose.yml",
      "-f",
      "compose.dev.yml",
      "exec",
      "-T",
      "backend",
      "python",
      "-m",
      "app.manage_accounts",
      "revoke",
      "stage4-revoke@example.test",
    ],
    { cwd: resolve(".."), timeout: 10000 },
  );
  await save(page);
  await expect(dialog(page).getByRole("alert")).toContainText(
    "пользователь больше недоступен",
  );
  await expect(formTitle(page)).toHaveValue("Назначение после отзыва");
  await assign(page, "Без ответственного");
  await save(page);
  await savedDetail(page, "Назначение после отзыва");
  expect((await task(page, "Назначение после отзыва")).assignee_id).toBeNull();
});

test("rotation retires an open draft and mobile creation and editing fit all target viewports", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setup(page);
  await create(page, "Изолированный черновик");
  const second = await context.newPage();
  await cookie(context, "edit-a-next");
  await second.goto("/");
  await expect(
    second.getByRole("button", { name: "Профиль и настройки" }),
  ).toBeVisible();
  await expect(dialog(page)).toHaveCount(0);
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(
    "Изолированный черновик",
  );
  await second.close();
  await create(page, "Мобильная задача Stage 4");
  await shot(page, "mobile-create");
  await field(page, "Родительская задача").click();
  await page.getByRole("searchbox").fill("Личные проекты");
  await shot(page, "mobile-parent-picker");
  await page
    .getByRole("button", { name: "Личные проекты", exact: true })
    .click();
  await dialog(page).getByRole("button", { name: "Отмена" }).click();
  await shot(page, "mobile-unsaved-confirmation");
  await page.getByRole("button", { name: "Продолжить редактирование" }).click();
  await save(page);
  await savedDetail(page, "Мобильная задача Stage 4");
  await page.getByRole("button", { name: "Изменить" }).click();
  await expect(formTitle(page)).toHaveValue("Мобильная задача Stage 4");
  await shot(page, "mobile-edit");
  await field(page, "Описание задачи").fill("Обновлено с телефона");
  for (const theme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    for (const width of [360, 390, 768, 1280, 1440, 1920]) {
      await page.setViewportSize({ width, height: 844 });
      expect(
        await dialog(page).evaluate(
          (element) => element.scrollWidth <= element.clientWidth,
        ),
      ).toBe(true);
      await expect(
        dialog(page).getByRole("button", { name: "Сохранить", exact: true }),
      ).toBeInViewport();
    }
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await shot(page, "mobile-edit-light");
  await save(page);
  await savedDetail(page, "Мобильная задача Stage 4");
  expect(await task(page, "Мобильная задача Stage 4")).toMatchObject({
    description: "Обновлено с телефона",
    parent_id: (await task(page, "Личные проекты")).id,
  });
});
test("the ALL picker includes a project hidden by MY, and a visible read-only parent accepts children", async ({
  page,
}) => {
  await setup(page, "edit-a", "Мои");
  await expect(taskRow(page, "Проекты Алексея")).toHaveCount(0);
  await create(page, "Подзадача вне исходного фильтра");
  await chooseParent(page, "Проекты Алексея");
  await save(page);
  await savedDetail(page, "Подзадача вне исходного фильтра");
  const parent = await task(page, "Проекты Алексея");
  expect((await task(page, "Подзадача вне исходного фильтра")).parent_id).toBe(
    parent.id,
  );
  await closeDetail(page);
  const root = await detail(page, "Проекты Алексея");
  await expect(root.getByRole("button", { name: "Изменить" })).toHaveCount(0);
  await root.getByRole("button", { name: "Добавить подзадачу" }).click();
  await expect(
    dialog(page).getByText("Родительская задача — Проекты Алексея"),
  ).toBeVisible();
  await formTitle(page).fill("Подзадача в чужом проекте");
  await save(page);
  await savedDetail(page, "Подзадача в чужом проекте");
  expect((await task(page, "Подзадача в чужом проекте")).parent_id).toBe(
    parent.id,
  );
});

test("logout in a second tab discards a draft even when another account then signs in", async ({
  page,
  context,
}) => {
  await setup(page, "edit-logout");
  await create(page, "Черновик до выхода");
  const second = await context.newPage();
  await second.goto("/");
  await second.getByRole("button", { name: "Профиль и настройки" }).click();
  await second.getByRole("menuitem", { name: "Выйти" }).click();
  await expect(
    page.getByRole("link", { name: "Войти через Google" }),
  ).toBeVisible();
  await expect(dialog(page)).toHaveCount(0);
  await cookie(context, "edit-b");
  await second.reload();
  await expect(
    page.getByRole("button", { name: "Профиль и настройки" }),
  ).toHaveText("А");
  await page.getByRole("button", { name: "Создать задачу" }).click();
  await expect(formTitle(page)).toHaveValue("");
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(
    "Черновик до выхода",
  );
  const rows = (await (
    await workspaceGet(page, "/api/tasks?scope=all")
  ).json()) as TreeTask[];
  expect(rows.some((item) => item.title === "Черновик до выхода")).toBe(false);
});
