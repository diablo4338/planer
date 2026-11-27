// @vitest-environment jsdom
import { useState } from "react";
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
import { listEvents } from "../api/generated/client";
import type { CalendarEvent, TaskScope } from "../api/generated/models";
import { createAppClient, sessionKey, type Session } from "../query";
import { CalendarPanel } from "./calendar-panel";
import { selectDay } from "./dates";
import { eventQueryKey } from "./events";

vi.mock("../api/generated/client", () => ({ listEvents: vi.fn() }));
const session = {
  generation: "session",
  user: {
    id: "member",
    name: "",
    email: "",
    csrf_token: "fake",
    avatar_url: null,
  },
} satisfies Session;
const start = "2026-11-26";
const byId = new Map([["parent", "Проект"]]);
const event = (
  title: string,
  fields: Partial<CalendarEvent> = {},
): CalendarEvent => ({
  task_id: title,
  title,
  event_date: start,
  event_time: null,
  event_description: null,
  status: "open",
  parent_id: null,
  author_id: session.user.id,
  assignee_id: null,
  assignee_name: null,
  ...fields,
});
const fixture = [
  event("Готовая работа", { status: "done" }),
  event("Длинный заголовок ".repeat(8), {
    event_time: "14:30:00",
    event_description: "Описание",
    parent_id: "parent",
    status: "in_progress",
  }),
  event("Другой день", { event_date: "2026-11-29" }),
];

function setup() {
  const client = createAppClient();
  client.setDefaultOptions({ queries: { retry: false, staleTime: Infinity } });
  client.setQueryData(sessionKey, session);
  const reveal = vi.fn();
  function Harness() {
    const [scope, setScope] = useState<TaskScope>("my");
    const [selection, setSelection] = useState(() => selectDay(start));
    return (
      <>
        <button onClick={() => setScope("all")}>Все</button>
        <CalendarPanel
          scope={scope}
          session={session}
          selection={selection}
          onSelection={setSelection}
          onEvent={reveal}
          taskNames={byId}
        />
      </>
    );
  }
  const ui = render(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>,
  );
  return { ...ui, reveal, client };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.mocked(listEvents).mockResolvedValue(fixture);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const day = (grid: HTMLElement, value: string) =>
  grid.querySelector<HTMLButtonElement>(`[data-day="${value}"] button`)!;

test("calendar shows Monday first, chronological server results, marker counts and all-day/status labels", async () => {
  const { reveal } = setup();
  const grid = screen.getByRole("grid");
  expect(within(grid).getAllByRole("columnheader")[0]?.textContent).toBe("пн");
  await screen.findByText("Готовая работа");
  expect(day(grid, start).getAttribute("aria-label")).toContain("2 события");
  expect(day(grid, "2026-11-29").getAttribute("aria-label")).toContain(
    "1 событие",
  );
  expect(day(grid, "2026-11-28").querySelector(".calendar-marker")).toBeNull();
  const list = screen.getByRole("region", { name: "26 ноября" });
  const buttons = within(list).getAllByRole("button");
  expect(buttons[0]?.textContent).toContain("Весь день");
  expect(buttons[0]?.textContent).toContain("Готова");
  expect(buttons[1]?.textContent).toContain("14:30");
  expect(buttons[1]?.textContent).toContain("Проект");
  expect(buttons[1]?.textContent).toContain("В работе");
  fireEvent.click(buttons[1]!);
  expect(reveal).toHaveBeenCalledWith(fixture[1]);
  fireEvent.click(day(grid, "2026-11-29"));
  expect(screen.queryByText("Готовая работа")).toBeNull();
  expect(screen.getByText("Другой день")).toBeTruthy();
});

test("change scope retains the day and shows only the new query while it loads", async () => {
  let finish!: (events: CalendarEvent[]) => void;
  vi.mocked(listEvents).mockImplementation((params) =>
    params?.scope === "all"
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : Promise.resolve(fixture),
  );
  const { client } = setup();
  await screen.findByText("Готовая работа");
  fireEvent.click(screen.getByRole("button", { name: "Все" }));
  expect(screen.queryByText("Готовая работа")).toBeNull();
  expect(screen.getByRole("heading", { name: "26 ноября" })).toBeTruthy();
  await screen.findByText("Загружаем события…");
  await act(() => finish([event("Структурное событие из ALL")]));
  await screen.findByText("Структурное событие из ALL");
  expect(
    client.getQueryData(eventQueryKey(session, "my", "2026-11-01")),
  ).toEqual(fixture);
  expect(listEvents).toHaveBeenLastCalledWith(
    { scope: "all", from: "2026-11-01", to: "2026-12-01" },
    expect.any(Object),
  );
});

test("mixed days identify both ownership categories and omit the viewer's assignee name", async () => {
  vi.mocked(listEvents).mockResolvedValue([
    event("Своё событие", {
      assignee_id: session.user.id,
      assignee_name: "Имя зрителя",
    }),
    event("Чужое событие", {
      assignee_id: "someone",
      assignee_name: "Другой участник",
    }),
    event("Чужое без назначения", {
      author_id: "someone",
      event_date: "2026-11-29",
    }),
  ]);
  setup();
  const grid = screen.getByRole("grid");
  const myEvent = await screen.findByRole("button", {
    name: /Своё событие.*Моя задача/,
  });
  expect(myEvent.textContent).not.toContain("Имя зрителя");
  expect(
    screen.getByRole("button", { name: /Чужое событие.*Другой участник/ }),
  ).toBeTruthy();
  expect(day(grid, start).getAttribute("aria-label")).toMatch(
    /мои.*других участников/,
  );
  expect(
    day(grid, start).querySelectorAll(".calendar-marker-dot"),
  ).toHaveLength(2);
  fireEvent.click(day(grid, "2026-11-29"));
  expect(
    screen.getByRole("button", { name: /Чужое без назначения.*Не назначен/ }),
  ).toBeTruthy();
});

test("selecting an adjacent day changes the month and never displays old events", async () => {
  vi.mocked(listEvents).mockImplementation(async (range) =>
    range?.from === "2026-11-01" ? fixture : [],
  );
  setup();
  await screen.findByText("Готовая работа");
  fireEvent.click(day(screen.getByRole("grid"), "2026-12-01"));
  await screen.findByRole("heading", { name: "Декабрь 2026 г." });
  expect(screen.getByRole("heading", { name: "1 декабря" })).toBeTruthy();
  expect(screen.queryByText("Готовая работа")).toBeNull();
  expect(await screen.findByText("В этом месяце нет событий.")).toBeTruthy();
});

test("a slow previous month's response cannot replace the current month", async () => {
  let complete!: (events: CalendarEvent[]) => void;
  let signal: AbortSignal | null | undefined;
  vi.mocked(listEvents).mockImplementation((range, options) => {
    if (range?.from !== "2026-11-01")
      return Promise.resolve([
        event("Декабрьское событие", { event_date: "2026-12-26" }),
      ]);
    signal = options?.signal;
    return new Promise((resolve) => {
      complete = resolve;
    });
  });
  setup();
  await waitFor(() => expect(listEvents).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("button", { name: "Следующий месяц" }));
  await screen.findByText("Декабрьское событие");
  expect(signal?.aborted).toBe(true);
  await act(() => complete(fixture));
  expect(screen.queryByText("Готовая работа")).toBeNull();
  expect(screen.getByText("Декабрьское событие")).toBeTruthy();
});

test("a network failure can be retried as an empty month", async () => {
  vi.mocked(listEvents)
    .mockRejectedValueOnce(new TypeError("Network"))
    .mockResolvedValueOnce([]);
  setup();
  await screen.findByRole("alert");
  fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
  await screen.findByText("В этом месяце нет событий.");
  expect(listEvents).toHaveBeenCalledTimes(2);
});
