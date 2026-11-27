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
import { createRef } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  createTask,
  getTask,
  listTasks,
  updateTask,
} from "../api/generated/client";
import type { TaskDetails } from "../api/generated/models";
import { ApiError } from "../api/request";
import { createAppClient, sessionKey, type Session } from "../query";
import { TaskEditor, type EditorHandle, type EditorMode } from "./task-editor";

vi.mock("../api/generated/client", () => ({
  createTask: vi.fn(),
  updateTask: vi.fn(),
  getTask: vi.fn(),
  listTasks: vi.fn(),
}));

const id = "60d37d79-3e39-4394-a1d7-817924edfed4";
const parent = "dd36f203-06e3-4497-8567-9b4a029f4132";
const user = {
  id: "92c44c83-ed02-4a2c-a247-8225344341c2",
  name: "Мария",
  email: "a@example.test",
  csrf_token: "fixture-csrf",
  avatar_url: null,
};
const session = { user, generation: "first-generation" } satisfies Session;
const task: TaskDetails = {
  id,
  parent_id: parent,
  title: "Встреча",
  description: "Изначальный текст",
  author_id: user.id,
  assignee_id: null,
  event_date: null,
  event_time: null,
  event_description: null,
  created_at: "",
  updated_at: "",
  status: "open",
  version: 4,
  permissions: {
    editable_fields: [
      "title",
      "description",
      "parent_id",
      "event_date",
      "event_time",
      "event_description",
    ],
    can_assign: true,
    allowed_transitions: [],
  },
};
const nextTask = {
  ...task,
  version: 5,
  description: "Новое описание на сервере",
};
const editing = { kind: "edit", taskId: id } as const;

function setup(mode: EditorMode = { kind: "create" }) {
  const ref = createRef<EditorHandle>();
  const client = createAppClient();
  client.setQueryData(sessionKey, session);
  const close = vi.fn();
  const saved = vi.fn((_, next?: () => void) => {
    next?.();
  });
  render(
    <QueryClientProvider client={client}>
      <TaskEditor
        ref={ref}
        mode={mode}
        session={session}
        users={[user]}
        usersLoading={false}
        usersError={null}
        retryUsers={vi.fn()}
        close={close}
        onSaved={saved}
        restoreFocus={vi.fn()}
      />
    </QueryClientProvider>,
  );
  return { ref, client, close, saved };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.mocked(getTask).mockResolvedValue(task);
  vi.mocked(listTasks).mockResolvedValue([]);
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const submit = () =>
  fireEvent.click(screen.getByRole("button", { name: /^Сохранить$/ }));
const title = () => screen.getByLabelText(/^Название/) as HTMLInputElement;

test("clean closure is immediate and required title validation never dispatches", async () => {
  const { close } = setup();
  submit();
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Введите название",
  );
  expect(createTask).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Отмена" }));
  expect(close).toHaveBeenCalledOnce();
});

test("child initializes parent and dispatches one stable request despite double submission", async () => {
  const pending = deferred<TaskDetails>();
  vi.mocked(createTask).mockReturnValue(pending.promise);
  const { saved } = setup({
    kind: "create",
    parentId: parent,
    parentTitle: "Семья",
  });
  expect(screen.getByText(/Родительская задача — Семья/)).toBeTruthy();
  fireEvent.change(title(), { target: { value: "  Подзадача  " } });
  submit();
  submit();
  await waitFor(() => expect(createTask).toHaveBeenCalledOnce());
  const [body, options] = vi.mocked(createTask).mock.calls[0]!;
  expect(body).toMatchObject({
    title: "Подзадача",
    parent_id: parent,
    assignee_id: null,
  });
  expect(body.id).toMatch(/^[a-f\d-]{36}$/);
  expect(options?.session?.csrfToken).toBe(user.csrf_token);
  await act(() => pending.resolve({ ...task, id: body.id }));
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
});

test("uncertain create keeps exact payload and prevents editing before explicit resolution", async () => {
  vi.mocked(createTask)
    .mockRejectedValueOnce(new TypeError("Network"))
    .mockResolvedValueOnce(task);
  const { saved } = setup();
  fireEvent.change(title(), { target: { value: "Исходные данные" } });
  submit();
  await screen.findByText(/Сервер мог сохранить/);
  expect(title().matches(":disabled")).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Повторить попытку" }));
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  expect(vi.mocked(createTask).mock.calls.map(([body]) => body)).toEqual([
    vi.mocked(createTask).mock.calls[0]![0],
    vi.mocked(createTask).mock.calls[0]![0],
  ]);
});

test("validation and failed save retain draft without executing pending navigation", async () => {
  const { ref } = setup();
  const navigate = vi.fn();
  fireEvent.change(screen.getByLabelText("Описание задачи"), {
    target: { value: "Несохранённый текст" },
  });
  act(() => ref.current!.navigate(navigate));
  fireEvent.click(
    screen.getByRole("button", { name: "Сохранить и продолжить" }),
  );
  await screen.findByText("Введите название.");
  expect(navigate).not.toHaveBeenCalled();
  expect(
    (screen.getByLabelText("Описание задачи") as HTMLTextAreaElement).value,
  ).toBe("Несохранённый текст");
  fireEvent.change(title(), { target: { value: "Мой текст" } });
  vi.mocked(createTask)
    .mockRejectedValueOnce(
      new ApiError(422, { error: { code: "invalid_task" } }),
    )
    .mockResolvedValueOnce(task);
  act(() => ref.current!.navigate(navigate));
  fireEvent.click(
    screen.getByRole("button", { name: "Сохранить и продолжить" }),
  );
  await screen.findByText(/Сервер отклонил данные/);
  expect(navigate).not.toHaveBeenCalled();
  expect(title().value).toBe("Мой текст");
  act(() => {
    ref.current!.navigate(navigate);
    ref.current!.navigate(() => {
      throw new Error("second navigation should be ignored");
    });
  });
  fireEvent.click(
    screen.getByRole("button", { name: "Сохранить и продолжить" }),
  );
  await waitFor(() => expect(navigate).toHaveBeenCalledOnce());
});

test("background task refresh preserves input and captured PATCH version", async () => {
  const { client } = setup(editing);
  await screen.findByDisplayValue(task.title);
  const save = screen.getByRole("button", {
    name: /^Сохранить$/,
  }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  fireEvent.change(title(), { target: { value: "Изменённое название" } });
  vi.mocked(getTask).mockResolvedValue(nextTask);
  await act(() =>
    client.invalidateQueries({
      queryKey: ["workspace", session.generation, "editor-source"],
    }),
  );
  expect(title().value).toBe("Изменённое название");
  vi.mocked(updateTask).mockResolvedValue(nextTask);
  submit();
  await waitFor(() =>
    expect(updateTask).toHaveBeenCalledWith(
      id,
      { expected_version: 4, title: "Изменённое название" },
      expect.any(Object),
    ),
  );
});

test("state refreshed after conflict preserves copy until explicitly discarded", async () => {
  vi.mocked(getTask)
    .mockResolvedValueOnce(task)
    .mockResolvedValueOnce({
      ...nextTask,
      permissions: {
        editable_fields: [],
        can_assign: true,
        allowed_transitions: [],
      },
    });
  vi.mocked(updateTask).mockRejectedValue(
    new ApiError(409, { error: { code: "task_conflict" } }),
  );
  setup(editing);
  await screen.findByDisplayValue(task.title);
  fireEvent.change(title(), { target: { value: "Конфликтный черновик" } });
  submit();
  await screen.findByText(nextTask.description!);
  expect(title().value).toBe("Конфликтный черновик");
  expect(
    (
      screen.getByRole("button", {
        name: /^Сохранить$/,
      }) as HTMLButtonElement
    ).disabled,
  ).toBe(true);
  fireEvent.click(
    screen.getByRole("button", { name: "Загрузить версию сервера…" }),
  );
  const prompt = screen.getByRole("dialog", { name: "Заменить черновик?" });
  fireEvent.click(
    within(prompt).getByRole("button", {
      name: /^Заменить черновик$/,
    }),
  );
  await screen.findByRole("dialog", { name: "Назначение ответственного" });
  expect(title().readOnly).toBe(true);
  expect(title().value).toBe(task.title);
});

test.each(["create", "update"] as const)(
  "late %s reply has no effects after session rotation",
  async (kind) => {
    const pending = deferred<TaskDetails>();
    const action = kind === "create" ? createTask : updateTask;
    vi.mocked(action).mockReturnValue(pending.promise);
    const { client, saved } = setup(kind === "update" ? editing : undefined);
    if (kind === "update") await screen.findByDisplayValue(task.title);
    fireEvent.change(title(), { target: { value: "Закрываемый черновик" } });
    submit();
    await waitFor(() => expect(action).toHaveBeenCalledOnce());
    const mutation = client.getMutationCache().getAll()[0]!;
    client.setQueryData(sessionKey, { user, generation: "replacement" });
    await act(() => pending.resolve(nextTask));
    await waitFor(() => expect(mutation.state.status).toBe("success"));
    expect(saved).not.toHaveBeenCalled();
    expect(localStorage.length + sessionStorage.length).toBe(0);
  },
);

test("retired editor refuses a stale attempt under a different session", async () => {
  const { client } = setup();
  fireEvent.change(title(), { target: { value: "Старый черновик" } });
  client.setQueryData(sessionKey, { user, generation: "replacement" });
  await act(() => submit());
  expect(createTask).not.toHaveBeenCalled();
});
test("changing a date through the text field preserves dependent event values", async () => {
  const timed = {
    ...task,
    event_date: "2026-10-25",
    event_time: "14:30:00",
    event_description: "Встреча вечером",
  };
  vi.mocked(getTask).mockResolvedValue(timed);
  vi.mocked(updateTask).mockResolvedValue({
    ...timed,
    event_date: "2027-03-28",
    version: 5,
  });
  setup(editing);
  await screen.findByDisplayValue(task.title);
  fireEvent.click(screen.getByRole("button", { name: /^Дата$/ }));
  const date = screen.getByLabelText("Введите дату события");
  fireEvent.change(date, { target: { value: "" } });
  fireEvent.change(date, { target: { value: "2027-03-28" } });
  await waitFor(() => expect(screen.getByDisplayValue("14:30")).toBeTruthy());
  expect(screen.getByDisplayValue(timed.event_description)).toBeTruthy();
  submit();
  await waitFor(() =>
    expect(updateTask).toHaveBeenCalledWith(
      id,
      { expected_version: 4, event_date: "2027-03-28" },
      expect.any(Object),
    ),
  );
});

test("native unload protection follows meaningful dirty state and reversion", async () => {
  setup(editing);
  await screen.findByDisplayValue(task.title);
  const blocked = () =>
    !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
  expect(blocked()).toBe(false);
  fireEvent.change(title(), { target: { value: "  Встреча  " } });
  expect(blocked()).toBe(false);
  fireEvent.change(title(), { target: { value: "Черновик" } });
  expect(blocked()).toBe(true);
  fireEvent.change(title(), { target: { value: task.title } });
  expect(blocked()).toBe(false);
});

test("an old form authentication failure leaves a newer generation active", async () => {
  const pending = deferred<TaskDetails>();
  vi.mocked(createTask).mockReturnValue(pending.promise);
  const { client, saved } = setup();
  fireEvent.change(title(), { target: { value: "Черновик" } });
  submit();
  await waitFor(() => expect(createTask).toHaveBeenCalledOnce());
  const operation = client.getMutationCache().getAll()[0]!;
  const other = { user: { ...user, id: parent }, generation: "new-account" };
  client.setQueryData(sessionKey, other);
  await act(() =>
    pending.reject(
      new ApiError(401, { error: { code: "authentication_required" } }),
    ),
  );
  await waitFor(() => expect(operation.state.status).toBe("error"));
  expect(client.getQueryData(sessionKey)).toEqual(other);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(saved).not.toHaveBeenCalled();
});
