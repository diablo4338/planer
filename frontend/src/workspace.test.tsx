// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App";
import {
  getCurrentUser,
  getTask,
  getTaskAncestors,
  listAssignableUsers,
  listEvents,
  listTasks,
  logout,
  transitionTask,
} from "./api/generated/client";
import type {
  CalendarEvent,
  CurrentUser,
  TaskDetails,
  TreeTask,
} from "./api/generated/models";
import { ApiError, SessionChangedError } from "./api/request";
import { workspaceToday } from "./calendar/dates";
import {
  createAppClient,
  sessionKey,
  sessionWorkspaceKey,
  taskListKey,
  type Session,
} from "./query";
import { TaskTree } from "./task-tree";
import { visibleRows } from "./tree-data";
import { createWorkspaceStore } from "./workspace-store";

vi.mock("./api/generated/client", () => ({
  getCurrentUser: vi.fn(),
  getTask: vi.fn(),
  getTaskAncestors: vi.fn(),
  listAssignableUsers: vi.fn(),
  listEvents: vi.fn(),
  listTasks: vi.fn(),
  logout: vi.fn(),
  transitionTask: vi.fn(),
}));

const user: CurrentUser = {
  id: "maria",
  name: "Мария",
  email: "maria@example.test",
  avatar_url: null,
  csrf_token: "fixture",
};
const instant = "2026-11-26T13:30:00Z";
function row(
  id: string,
  title: string,
  parent_id: string | null = null,
  matches_scope = true,
): TreeTask {
  return {
    id,
    title,
    parent_id,
    matches_scope,
    has_event: false,
    assignee_id: null,
    assignee_name: null,
    author_id: user.id,
    status: "open",
    version: 1,
    created_at: instant,
    updated_at: instant,
  };
}
const root = {
  ...row("root", "Дом и семья", null, false),
  author_id: "other-author",
};
const child = { ...row("child", "Позвонить", "root"), has_event: true };
const side = row("side", "Сад");
const nested = row("nested", "Полить", "side");
const details: TaskDetails = {
  ...child,
  description: "Уточнить расписание.",
  event_date: "2026-11-26",
  event_time: null,
  event_description: null,
  permissions: {
    editable_fields: [],
    allowed_transitions: ["done"],
    can_assign: false,
  },
};

function setup() {
  const client = createAppClient();
  client.setDefaultOptions({
    queries: { retry: false, staleTime: Infinity },
    mutations: { retry: false },
  });
  render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );
  return client;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  history.replaceState(null, "");
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
  vi.mocked(getCurrentUser).mockResolvedValue(user);
  vi.mocked(listEvents).mockResolvedValue([]);
  vi.mocked(listTasks).mockImplementation(async (params) =>
    params?.scope === "all"
      ? [root, child, side, nested, row("all", "Другие задачи")]
      : [root, child, side, nested],
  );
  vi.mocked(listAssignableUsers).mockResolvedValue([
    { id: user.id, name: user.name },
  ]);
  vi.mocked(getTask).mockResolvedValue(details);
  vi.mocked(getTaskAncestors).mockResolvedValue(["root"]);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("authentication waits before rendering content and a 401 shows the sign-in link", async () => {
  const check = deferred<CurrentUser>();
  vi.mocked(getCurrentUser).mockReturnValue(check.promise);
  setup();
  expect(screen.getByRole("status").textContent).toContain("Проверяем");
  expect(screen.queryByText(root.title)).toBeNull();
  await act(() => check.resolve(user));
  expect(await screen.findByText(root.title)).toBeTruthy();

  cleanup();
  vi.mocked(getCurrentUser).mockRejectedValue(new ApiError(401, null));
  setup();
  expect(
    (
      await screen.findByRole("link", { name: "Войти через Google" })
    ).getAttribute("href"),
  ).toBe("/api/auth/google");
  expect(screen.queryByText(root.title)).toBeNull();
});

test("a network failure during authentication offers a retry", async () => {
  vi.mocked(getCurrentUser).mockRejectedValueOnce(new TypeError("Network"));
  setup();
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Проверьте соединение",
  );
  expect(screen.queryByRole("link", { name: "Войти через Google" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
  expect(await screen.findByText(root.title)).toBeTruthy();
});

test("structural rows, separate expansion targets, scope cache and expansion persistence", async () => {
  const client = setup();
  expect(await screen.findByText("Ветка")).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: "Развернуть: Дом и семья" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Развернуть: Сад" }));
  expect(screen.getByText("Позвонить")).toBeTruthy();
  expect(screen.getByText("Полить")).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /^Все$/ }));
  expect(await screen.findByText("Другие задачи")).toBeTruthy();
  expect(screen.getByText("Позвонить")).toBeTruthy();
  expect(
    client.getQueryData([
      ...taskListKey(client.getQueryData<Session>(sessionKey)!),
      "my",
    ]),
  ).toBeTruthy();
  expect(
    client.getQueryData([
      ...taskListKey(client.getQueryData<Session>(sessionKey)!),
      "all",
    ]),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /^Мои$/ }));
  expect(screen.queryByText("Другие задачи")).toBeNull();
  expect(createWorkspaceStore(user.id).getState().expanded).toEqual([
    "root",
    "side",
  ]);
  expect(createWorkspaceStore("another").getState().expanded).toEqual([]);
  fireEvent.click(
    screen.getByRole("button", { name: "Свернуть: Дом и семья" }),
  );
  expect(screen.queryByText("Позвонить")).toBeNull();
  expect(screen.getByText("Полить")).toBeTruthy();
});

async function openTask() {
  fireEvent.click(
    await screen.findByRole("button", { name: "Развернуть: Дом и семья" }),
  );
  fireEvent.click(screen.getByRole("button", { name: /^Позвонить/ }));
  return screen.getByRole("dialog");
}

test("details resolve independently, use allowed actions, and show date-only data", async () => {
  const task = deferred<TaskDetails>();
  vi.mocked(getTask).mockReturnValue(task.promise);
  setup();
  const panel = await openTask();
  expect(
    within(panel).getByRole("status", { name: "Загружаем задачу" }),
  ).toBeTruthy();
  await act(() => task.resolve(details));
  expect(await within(panel).findByText(/26 ноября 2026/)).toBeTruthy();
  expect(within(panel).getByText("Уточнить расписание.")).toBeTruthy();
  expect(within(panel).getByRole("button", { name: "Готова" })).toBeTruthy();
  const unavailable = within(panel).getByRole("button", { name: "В работе" });
  expect(unavailable.getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(unavailable);
  expect(transitionTask).not.toHaveBeenCalled();
});

test("detail failure and retry do not reveal actions without server permissions", async () => {
  vi.mocked(getTask)
    .mockRejectedValueOnce(new ApiError(404, null))
    .mockResolvedValueOnce({
      ...details,
      event_date: null,
      permissions: {
        editable_fields: [],
        allowed_transitions: [],
        can_assign: false,
      },
    });
  setup();
  const panel = await openTask();
  expect((await within(panel).findByRole("alert")).textContent).toContain(
    "Задача больше недоступна",
  );
  fireEvent.click(within(panel).getByRole("button", { name: "Повторить" }));
  expect(
    await within(panel).findByRole("heading", { name: "Сведения о задаче" }),
  ).toBeTruthy();
  expect(within(panel).queryByRole("heading", { name: "Событие" })).toBeNull();
  expect(within(panel).queryByText("Изменить статус")).toBeNull();
});

test("a pending transition blocks repetition and synchronizes committed status", async () => {
  const pending = deferred<TaskDetails>();
  vi.mocked(transitionTask).mockReturnValue(pending.promise);
  const committed: TaskDetails = {
    ...details,
    status: "done",
    version: 2,
    permissions: { ...details.permissions, allowed_transitions: ["open"] },
  };
  const client = setup();
  const panel = await openTask();
  const button = await within(panel).findByRole("button", { name: "Готова" });
  fireEvent.click(button);
  await waitFor(() =>
    expect(button.getAttribute("aria-disabled")).toBe("true"),
  );
  fireEvent.click(button);
  expect(transitionTask).toHaveBeenCalledOnce();
  expect(transitionTask).toHaveBeenCalledWith(
    "child",
    {
      expected_version: 1,
      target_status: "done",
    },
    expect.objectContaining({
      session: expect.objectContaining({ csrfToken: user.csrf_token }),
    }),
  );
  await act(() => pending.resolve(committed));
  await waitFor(() => expect(button.getAttribute("aria-pressed")).toBe("true"));
  fireEvent.click(button);
  expect(transitionTask).toHaveBeenCalledOnce();
  expect(
    await within(panel).findByRole("button", { name: "Открыта" }),
  ).toBeTruthy();
  expect(
    client.getQueryData([
      ...sessionWorkspaceKey(client.getQueryData<Session>(sessionKey)!),
      "task",
      "child",
    ]),
  ).toMatchObject({ status: "done", version: 2 });
});

test("conflicts refresh the authoritative version without an automatic retry", async () => {
  vi.mocked(getTask)
    .mockResolvedValueOnce(details)
    .mockResolvedValue({
      ...details,
      version: 4,
      status: "in_progress",
    });
  vi.mocked(transitionTask).mockRejectedValue(new ApiError(409, null));
  setup();
  const panel = await openTask();
  fireEvent.click(await within(panel).findByRole("button", { name: "Готова" }));
  expect((await within(panel).findByRole("alert")).textContent).toContain(
    "Задача изменилась",
  );
  const retry = within(panel).getByRole("button", {
    name: "Готова",
  }) as HTMLButtonElement;
  await waitFor(() => expect(retry.disabled).toBe(false));
  expect(transitionTask).toHaveBeenCalledOnce();
  fireEvent.click(retry);
  await waitFor(() =>
    expect(transitionTask).toHaveBeenLastCalledWith(
      "child",
      {
        target_status: "done",
        expected_version: 4,
      },
      expect.any(Object),
    ),
  );
});

test("logout clears protected cached data and preserves scope and expansion for the same user", async () => {
  vi.mocked(logout).mockResolvedValue(undefined);
  const client = setup();
  await screen.findByText(root.title);
  fireEvent.click(
    screen.getByRole("button", { name: "Развернуть: Дом и семья" }),
  );
  fireEvent.keyDown(
    screen.getByRole("button", { name: "Профиль и настройки" }),
    { key: "Enter" },
  );
  fireEvent.click(await screen.findByRole("menuitem", { name: "Выйти" }));
  expect(
    await screen.findByRole("link", { name: "Войти через Google" }),
  ).toBeTruthy();
  expect(client.getQueriesData({ queryKey: ["workspace"] })).toEqual([]);
  expect(createWorkspaceStore(user.id).getState().expanded).toEqual(["root"]);
  expect(client.getQueryData(sessionKey)).toBeNull();
  await act(() => client.invalidateQueries({ queryKey: sessionKey }));
  expect(await screen.findByText("Позвонить")).toBeTruthy();
});

test("empty workspace shows an explicit empty state", async () => {
  vi.mocked(listTasks).mockResolvedValue([]);
  setup();
  expect(
    await screen.findByRole("heading", { name: "Задач пока нет" }),
  ).toBeTruthy();
});

test("1101 levels are processed iteratively and the visual indentation stays capped", () => {
  const chain = Array.from({ length: 1101 }, (_, index) =>
    row(String(index), `Задача ${index}`, index ? String(index - 1) : null),
  );
  const ids = chain.map(({ id }) => id);
  expect(visibleRows(chain, new Set(ids)).at(-1)?.depth).toBe(1100);
  render(
    <TaskTree
      tasks={chain}
      expanded={ids}
      selected={ids.at(-1)!}
      userId={user.id}
      onToggle={vi.fn()}
      onSelect={vi.fn()}
    />,
  );
  expect(
    screen.getByText("Задача 1100", { exact: true }).closest("li")?.className,
  ).toContain("depth-4");
});
function activeSession(client: ReturnType<typeof createAppClient>) {
  return client.getQueryData<Session>(sessionKey)!;
}

const otherUser = {
  ...user,
  id: "alex",
  name: "Алексей",
  csrf_token: "other-fixture",
};
const rotatedUser = { ...user, csrf_token: "rotated-fixture" };

async function authenticateAs(
  client: ReturnType<typeof createAppClient>,
  identity: CurrentUser,
) {
  vi.mocked(getCurrentUser).mockResolvedValue(identity);
  await act(() => client.invalidateQueries({ queryKey: sessionKey }));
}

test("routine authentication refresh preserves the generation and open details, and rotation resets them", async () => {
  const client = setup();
  const panel = await openTask();
  await within(panel).findByText("Уточнить расписание.");
  const original = activeSession(client);
  await authenticateAs(client, { ...user });
  expect(activeSession(client).generation).toBe(original.generation);
  expect(screen.getByRole("dialog")).toBe(panel);
  await authenticateAs(client, rotatedUser);
  expect(activeSession(client).generation).not.toBe(original.generation);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(await screen.findByText("Позвонить")).toBeTruthy();
  expect(
    client.getQueriesData({ queryKey: sessionWorkspaceKey(original) }),
  ).toEqual([]);
});

test.each(["logout", "same", "different"] as const)(
  "a late status success after %s cannot restore data or show a notification",
  async (next) => {
    const pending = deferred<TaskDetails>();
    vi.mocked(transitionTask).mockReturnValue(pending.promise);
    const client = setup();
    const panel = await openTask();
    const original = activeSession(client);
    fireEvent.click(
      await within(panel).findByRole("button", { name: "Готова" }),
    );
    await waitFor(() => expect(transitionTask).toHaveBeenCalledOnce());
    const mutation = client.getMutationCache().getAll()[0]!;
    if (next === "logout") {
      vi.mocked(getCurrentUser).mockRejectedValue(new ApiError(401, null));
      await act(() => client.invalidateQueries({ queryKey: sessionKey }));
      await screen.findByRole("link", { name: "Войти через Google" });
    } else {
      await authenticateAs(client, next === "same" ? rotatedUser : otherUser);
      expect(activeSession(client).generation).not.toBe(original.generation);
    }
    await act(() =>
      pending.resolve({ ...details, status: "done", version: 2 }),
    );
    await waitFor(() => expect(mutation.state.status).toBe("success"));
    expect(
      client.getQueriesData({ queryKey: sessionWorkspaceKey(original) }),
    ).toEqual([]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByText("Статус обновлён")).toBeNull();
    if (next !== "logout")
      expect(activeSession(client).user.csrf_token).not.toBe(user.csrf_token);
  },
);

test.each([401, 403])(
  "late HTTP %s cannot disrupt or revalidate a newer session",
  async (status) => {
    let reject!: (error: ApiError) => void;
    const operation = new Promise<never>((_resolve, failure) => {
      reject = failure;
    });
    vi.mocked(transitionTask).mockReturnValueOnce(operation);
    const client = setup();
    const panel = await openTask();
    fireEvent.click(
      await within(panel).findByRole("button", { name: "Готова" }),
    );
    await waitFor(() => expect(transitionTask).toHaveBeenCalledOnce());
    const mutation = client.getMutationCache().getAll()[0]!;
    await authenticateAs(client, rotatedUser);
    const newer = activeSession(client);
    const meCalls = vi.mocked(getCurrentUser).mock.calls.length;
    await act(() =>
      reject(new ApiError(status, { error: { code: "csrf_rejected" } })),
    );
    await waitFor(() => expect(mutation.state.status).toBe("error"));
    expect(activeSession(client).generation).toBe(newer.generation);
    expect(getCurrentUser).toHaveBeenCalledTimes(meCalls);
    expect(screen.queryByRole("alert")).toBeNull();
  },
);

test.each(["logout", "switch"] as const)(
  "a late detail query is discarded after %s",
  async (next) => {
    const pending = deferred<TaskDetails>();
    vi.mocked(getTask).mockReturnValue(pending.promise);
    const client = setup();
    await openTask();
    await waitFor(() => expect(getTask).toHaveBeenCalledOnce());
    const [, options] = vi.mocked(getTask).mock.calls[0]!;
    const original = activeSession(client);
    if (next === "logout") {
      vi.mocked(getCurrentUser).mockRejectedValue(new ApiError(401, null));
      await act(() => client.invalidateQueries({ queryKey: sessionKey }));
    } else {
      await authenticateAs(client, otherUser);
    }
    expect(options?.signal?.aborted).toBe(true);
    await act(() => pending.resolve(details));
    expect(
      client.getQueriesData({ queryKey: sessionWorkspaceKey(original) }),
    ).toEqual([]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByText("Уточнить расписание.")).toBeNull();
  },
);

test("a cross-tab logout cancels stale authentication initialization", async () => {
  let listener: ((event: { data: string }) => void) | undefined;
  vi.stubGlobal(
    "BroadcastChannel",
    class {
      set onmessage(handler: typeof listener) {
        listener = handler;
      }
      close() {}
      postMessage() {}
    },
  );
  const pending = deferred<CurrentUser>();
  vi.mocked(getCurrentUser)
    .mockReturnValueOnce(pending.promise)
    .mockRejectedValue(new ApiError(401, null));
  const client = setup();
  await waitFor(() => expect(getCurrentUser).toHaveBeenCalledOnce());
  const signal = vi.mocked(getCurrentUser).mock.calls[0]?.[0]?.signal;
  await act(() => listener?.({ data: "signed-out" }));
  await screen.findByRole("link", { name: "Войти через Google" });
  expect(signal?.aborted).toBe(true);
  await act(() => pending.resolve(user));
  expect(client.getQueryData(sessionKey)).toBeNull();
  expect(screen.queryByText(root.title)).toBeNull();
});

test("current CSRF rejection refreshes identity without replaying the transition", async () => {
  vi.mocked(transitionTask).mockRejectedValue(
    new ApiError(403, { error: { code: "csrf_rejected" } }),
  );
  const client = setup();
  const panel = await openTask();
  const original = activeSession(client);
  vi.mocked(getCurrentUser).mockResolvedValue(rotatedUser);
  fireEvent.click(await within(panel).findByRole("button", { name: "Готова" }));
  await waitFor(() =>
    expect(activeSession(client)?.user.csrf_token).toBe(rotatedUser.csrf_token),
  );
  expect(transitionTask).toHaveBeenCalledOnce();
  expect(activeSession(client).generation).not.toBe(original.generation);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

test("a workspace binding mismatch retires the initiating session without replay", async () => {
  const client = setup();
  await screen.findByText(root.title);
  const original = activeSession(client);
  vi.mocked(getCurrentUser).mockResolvedValue(rotatedUser);
  const dispatched = vi.fn();
  vi.mocked(listTasks).mockImplementation(async (params, options) => {
    if (
      params?.scope === "all" &&
      options?.session?.csrfToken === user.csrf_token
    ) {
      // The generated client is mocked here. Model the adapter's preflight
      // so a retiring observer retry is counted only if it could dispatch.
      if (!options.session.isCurrent()) throw new SessionChangedError();
      dispatched();
      throw new ApiError(403, { error: { code: "session_binding_mismatch" } });
    }
    return [root, child];
  });

  fireEvent.click(screen.getByRole("button", { name: /^Все$/ }));
  await waitFor(() =>
    expect(activeSession(client).generation).not.toBe(original.generation),
  );
  expect(activeSession(client).user.csrf_token).toBe(rotatedUser.csrf_token);
  expect(dispatched).toHaveBeenCalledOnce();
  await waitFor(() =>
    expect(
      client.getQueriesData({ queryKey: sessionWorkspaceKey(original) }),
    ).toEqual([]),
  );
});

test("a delayed signed-out notification preserves a confirmed newer workspace", async () => {
  let listener: ((event: { data: string }) => void) | undefined;
  vi.stubGlobal(
    "BroadcastChannel",
    class {
      set onmessage(handler: typeof listener) {
        listener = handler;
      }
      close() {}
      postMessage() {}
    },
  );
  const client = setup();
  const panel = await openTask();
  const original = activeSession(client);
  const pending = deferred<CurrentUser>();
  vi.mocked(getCurrentUser).mockReturnValueOnce(pending.promise);
  await act(() => listener?.({ data: "signed-out" }));
  expect(screen.getByRole("dialog")).toBe(panel);
  await act(() => pending.resolve(user));
  expect(activeSession(client).generation).toBe(original.generation);
  expect(screen.getByRole("dialog")).toBe(panel);
});

test("confirmed logout preserves scope and branches while another account receives its own preferences", async () => {
  vi.mocked(logout).mockResolvedValue(undefined);
  const client = setup();
  await screen.findByText(root.title);
  fireEvent.click(screen.getByRole("button", { name: /^Все$/ }));
  await screen.findByText("Другие задачи");
  await openTask();
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.keyDown(
    screen.getByRole("button", { name: "Профиль и настройки" }),
    { key: "Enter" },
  );
  fireEvent.click(await screen.findByRole("menuitem", { name: "Выйти" }));
  await screen.findByRole("link", { name: "Войти через Google" });
  const stored = localStorage.getItem("family-plan-workspace:maria");
  expect(JSON.parse(stored!)).toEqual({ scope: "all", expanded: ["root"] });
  expect(sessionStorage.length).toBe(0);
  expect(stored).not.toContain(user.csrf_token);
  expect(client.getQueriesData({ queryKey: ["workspace"] })).toEqual([]);

  await authenticateAs(client, otherUser);
  await screen.findByText(root.title);
  expect(
    screen.getByRole("button", { name: /^Мои$/ }).getAttribute("aria-pressed"),
  ).toBe("true");
  expect(screen.queryByText("Позвонить")).toBeNull();

  await authenticateAs(client, rotatedUser);
  expect(await screen.findByText("Другие задачи")).toBeTruthy();
  expect(screen.getByText("Позвонить")).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});
function seedCalendar(title: string, id = child.id) {
  vi.mocked(listEvents).mockResolvedValue([
    {
      task_id: id,
      title,
      parent_id: root.id,
      author_id: user.id,
      assignee_id: null,
      assignee_name: null,
      event_date: workspaceToday(),
      event_time: null,
      event_description: null,
      status: "open",
    },
  ]);
}

async function calendarEventButton(title: string) {
  return within(
    await screen.findByRole("complementary", { name: "Календарь" }),
  ).findByRole("button", { name: new RegExp(title) });
}

test("a stale event outside MY offers an explicit ALL reveal", async () => {
  seedCalendar("Событие вне фильтра");
  const client = setup();
  const event = await calendarEventButton("Событие вне фильтра");
  vi.mocked(listTasks).mockImplementation(async (params) =>
    params?.scope === "all" ? [root, child] : [root],
  );
  fireEvent.click(event);
  await screen.findByText(/Событие вне фильтра.*вне текущего фильтра/);
  expect(
    screen.getByRole("button", { name: /^Мои$/ }).getAttribute("aria-pressed"),
  ).toBe("true");
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: "Показать во всех задачах" }),
  );
  expect(await screen.findByRole("dialog", { name: "Позвонить" })).toBeTruthy();
  const active = client.getQueryData<Session>(sessionKey)!;
  expect(client.getQueryData([...taskListKey(active), "all"])).toEqual([
    root,
    child,
  ]);
});

test("a task missing during event reveal reports failure without switching scope", async () => {
  seedCalendar("Удалённая задача");
  vi.mocked(getTaskAncestors).mockRejectedValue(
    new ApiError(404, { error: { code: "task_not_found" } }),
  );
  setup();
  fireEvent.click(await calendarEventButton("Удалённая задача"));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Задача больше недоступна",
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(
    screen.getByRole("button", { name: /^Мои$/ }).getAttribute("aria-pressed"),
  ).toBe("true");
});

test("an old month response after switching accounts cannot refill the active calendar", async () => {
  const request = deferred<CalendarEvent[]>();
  vi.mocked(listEvents)
    .mockReturnValueOnce(request.promise)
    .mockResolvedValue([]);
  const client = setup();
  await waitFor(() => expect(listEvents).toHaveBeenCalledOnce());
  const old = activeSession(client);
  const options = vi.mocked(listEvents).mock.calls[0]?.[1];
  await authenticateAs(client, otherUser);
  expect(options?.signal?.aborted).toBe(true);
  await act(() =>
    request.resolve([
      {
        task_id: child.id,
        title: "Событие старого аккаунта",
        parent_id: root.id,
        author_id: user.id,
        assignee_id: null,
        assignee_name: null,
        event_date: workspaceToday(),
        event_time: null,
        event_description: null,
        status: "open",
      },
    ]),
  );
  expect(screen.queryByText("Событие старого аккаунта")).toBeNull();
  await waitFor(() =>
    expect(
      client.getQueriesData({ queryKey: sessionWorkspaceKey(old) }),
    ).toEqual([]),
  );
});

test("delayed event-to-task reads cannot reopen a task after same-user rotation", async () => {
  seedCalendar("Событие старого сеанса");
  const path = deferred<string[]>();
  vi.mocked(getTaskAncestors).mockReturnValue(path.promise);
  const client = setup();
  fireEvent.click(await calendarEventButton("Событие старого сеанса"));
  await waitFor(() => expect(getTaskAncestors).toHaveBeenCalledOnce());
  await authenticateAs(client, rotatedUser);
  await act(() => path.resolve([root.id]));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(getTask).not.toHaveBeenCalled();
});

test("a dirty calendar reveal intent is retired together with its session", async () => {
  seedCalendar("Цель старого черновика");
  const client = setup();
  await screen.findByText(root.title);
  fireEvent.click(screen.getByRole("button", { name: "Создать задачу" }));
  fireEvent.change(await screen.findByLabelText(/^Название/), {
    target: { value: "Старый черновик" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Открыть календарь" }));
  const choose = await screen.findByRole("dialog", {
    name: "Перейти к событию",
  });
  fireEvent.click(
    await within(choose).findByRole("button", {
      name: /Цель старого черновика/,
    }),
  );
  await screen.findByRole("dialog", { name: "Несохранённые изменения" });
  await authenticateAs(client, rotatedUser);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(getTaskAncestors).not.toHaveBeenCalled();
  expect(localStorage.getItem("Старый черновик")).toBeNull();
});
