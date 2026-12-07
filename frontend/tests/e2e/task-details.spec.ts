import { expect, test } from "@playwright/test";
import { resolve } from "node:path";
import type { TaskDetails, TaskStatus } from "../../src/api/generated/models";

const user = {
  id: "maria",
  name: "Мария",
  email: "maria@example.test",
  csrf_token: "fixture",
  avatar_url: null,
};
const assignee = { id: "alex", name: "Алексей" };
const date = "2026-11-26T13:30:00Z";
const root: TaskDetails = {
  id: "root",
  title: "Подготовить семейную поездку",
  parent_id: null,
  author_id: assignee.id,
  assignee_id: user.id,
  created_at: date,
  updated_at: date,
  status: "open",
  description: "Проверить билеты и документы.\nСобрать вещи по списку.",
  event_date: "2026-12-15",
  event_time: "09:30",
  event_description: "Встречаемся у главного входа.",
  version: 1,
  permissions: {
    editable_fields: ["title", "description"],
    allowed_transitions: ["in_progress", "done"],
    can_assign: true,
  },
};
const child: TaskDetails = {
  ...root,
  id: "tickets",
  title: "Купить билеты",
  parent_id: root.id,
  status: "done",
  description: null,
  event_date: null,
  event_time: null,
  event_description: null,
  permissions: {
    editable_fields: [],
    allowed_transitions: [],
    can_assign: false,
  },
};
const longDescription = Array.from(
  { length: 60 },
  (_, index) =>
    `Пункт ${index + 1}. Проверить документы и подтверждение брони.`,
).join("\n");

for (const colorScheme of ["light", "dark"] as const) {
  test(`task details layout and interactions in ${colorScheme}`, async ({
    page,
  }, testInfo) => {
    let task = root;
    let transitions = 0;
    let detailReads = 0;
    await page.emulateMedia({ colorScheme });
    await page.route("**/api/**", async (route) => {
      const { pathname } = new URL(route.request().url());
      switch (pathname) {
        case "/api/users/me":
          return route.fulfill({ json: user });
        case "/api/users":
          return route.fulfill({ json: [user, assignee] });
        case "/api/tasks":
          return route.fulfill({
            json: [
              task,
              child,
              {
                ...child,
                id: "bags",
                title: "Собрать сумки",
                status: "in_progress",
              },
            ].map((row) => ({
              ...row,
              matches_scope: true,
              has_event: !!row.event_date,
              assignee_name: user.name,
            })),
          });
        case "/api/tasks/root":
          detailReads++;
          if (detailReads === 1) {
            await page
              .getByRole("status", { name: "Загружаем задачу" })
              .waitFor();
            return route.fulfill({ status: 403, json: {} });
          }
          return route.fulfill({ json: task });
        case "/api/tasks/tickets":
          return route.fulfill({ json: child });
        case "/api/tasks/root/ancestors":
        case "/api/events":
          return route.fulfill({ json: [] });
        case "/api/tasks/tickets/ancestors":
          return route.fulfill({ json: [root.id] });
        case "/api/tasks/root/transition": {
          transitions++;
          const { target_status } = route.request().postDataJSON() as {
            target_status: TaskStatus;
          };
          task = {
            ...task,
            status: target_status,
            version: task.version + 1,
            permissions: {
              ...task.permissions,
              allowed_transitions: (
                ["open", "in_progress", "done"] as const
              ).filter((status) => status !== target_status),
            },
          };
          return route.fulfill({ json: task });
        }
        default:
          return route.fulfill({ status: 404, json: {} });
      }
    });

    await page.goto("/");
    const row = page.getByRole("button", {
      name: new RegExp(`^${root.title}`),
    });
    await row.click();
    const panel = page.getByRole("dialog", { name: root.title });
    const close = panel.getByRole("button", { name: "Закрыть задачу" });
    await expect(close).toBeFocused();
    const retry = panel.getByRole("button", { name: "Повторить" });
    await expect(retry).toBeVisible();
    await retry.click();
    await expect(panel.getByText(root.event_description!)).toBeVisible();
    await expect(panel.getByText(root.description!)).toBeVisible();
    await expect(panel.getByText(assignee.name)).toBeVisible();
    await expect(panel.getByText("09:30", { exact: true })).toBeVisible();
    await expect(
      panel.getByRole("button", { name: /^Собрать сумки/ }),
    ).toBeVisible();
    await close.focus();
    if (process.env.DETAILS_SCREENSHOTS) {
      await page.mouse.move(2, 2);
      await page.screenshot({
        path: resolve(
          process.env.DETAILS_SCREENSHOTS,
          `${testInfo.project.name}-${colorScheme}-after.png`,
        ),
        animations: "disabled",
      });
    }
    await page.keyboard.press("Shift+Tab");
    await expect(panel.getByRole("button", { name: "Изменить" })).toBeFocused();
    const group = panel.getByRole("group", { name: "Изменить статус" });
    for (const [index, name] of [
      "Открыта",
      "В работе",
      "Готова",
      "Открыта",
    ].entries()) {
      const segment = group.getByRole("button", { name, exact: true });
      await segment.click();
      await expect(segment).toHaveAttribute("aria-pressed", "true");
      expect(transitions).toBe(index);
    }

    await panel
      .getByRole("button", { name: new RegExp(`^${child.title}`) })
      .click();
    const nested = page.getByRole("dialog", { name: child.title });
    await expect(
      nested.getByRole("navigation", { name: "Путь к задаче" }),
    ).toContainText(root.title);
    for (const name of ["Описание", "Событие", "Изменить статус"]) {
      await expect(nested.getByRole("heading", { name })).toHaveCount(0);
    }
    await expect(nested.getByRole("button", { name: "Изменить" })).toHaveCount(
      0,
    );
    await page.keyboard.press("Escape");
    await expect(row).toBeFocused();

    task = { ...task, description: longDescription };
    await page.reload();
    await row.click();
    const edit = panel.getByRole("button", { name: "Изменить" });
    await expect(panel.getByText(/Пункт 60/)).toBeVisible();
    const [editBefore, closeBefore] = await Promise.all([
      edit.boundingBox(),
      close.boundingBox(),
    ]);
    const scroll = await panel.locator(".details-body").evaluate((body) => {
      body.scrollTop = body.scrollHeight;
      return {
        top: body.scrollTop,
        width: body.clientWidth,
        scrollWidth: body.scrollWidth,
      };
    });
    expect(scroll.top).toBeGreaterThan(0);
    expect(scroll.scrollWidth).toBe(scroll.width);
    expect(await edit.boundingBox()).toEqual(editBefore);
    expect(await close.boundingBox()).toEqual(closeBefore);
    await edit.click();
    const editor = page.getByRole("dialog", { name: "Редактирование задачи" });
    await editor.getByLabel(/^Название/).fill("Черновик");
    await page.keyboard.press("Escape");
    await expect(
      page.getByRole("button", { name: "Продолжить редактирование" }),
    ).toBeVisible();
  });
}
