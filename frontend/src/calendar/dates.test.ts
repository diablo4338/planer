import { expect, test } from "vitest";
import type { CalendarEvent, TreeTask } from "../api/generated/models";
import {
  fullDayLabel,
  monthRange,
  offsetMonth,
  pickerDate,
  pickerDay,
  selectDay,
  selectMonth,
  workspaceToday,
} from "./dates";
import { eventQueryKey, eventsByDay } from "./events";
import { matchesAncestorPath } from "./reveal-path";

test.each([
  ["2026-11-25T23:30:00Z", "2026-11-26", "2026-11-25"],
  ["2027-03-27T23:15:00Z", "2027-03-28", "2027-03-27"],
  ["2026-10-24T22:15:00Z", "2026-10-25", "2026-10-24"],
])(
  "workspace today is civil daylight-saving aware at %s",
  (time, berlin, california) => {
    const now = new Date(time);
    expect(workspaceToday(now, "Europe/Berlin")).toBe(berlin);
    expect(workspaceToday(now, "America/Los_Angeles")).toBe(california);
  },
);

test.each([
  ["2026-12-01", 1, "2027-01-01"],
  ["2027-01-01", -1, "2026-12-01"],
  ["2026-02-01", 1, "2026-03-01"],
  ["2028-02-01", 1, "2028-03-01"],
  ["2026-04-01", 1, "2026-05-01"],
])(
  "moves month %s by %s when constructing the exclusive range",
  (from, delta, to) => {
    expect(offsetMonth(from, delta)).toBe(to);
    expect(monthRange(from)).toEqual({ from, to: offsetMonth(from, 1) });
  },
);

test.each([
  ["2028-01-31", "2028-02-01", "2028-02-29"],
  ["2027-01-31", "2027-02-01", "2027-02-28"],
  ["2027-03-31", "2027-04-01", "2027-04-30"],
  ["2026-12-26", "2027-01-01", "2027-01-26"],
])("clamps the carried day number from %s", (from, month, day) => {
  expect(selectMonth(selectDay(from), month)).toEqual({ month, day });
});

test.each([
  "2028-02-29",
  "2027-03-28",
  "2026-10-25",
  "2027-01-01",
  "0096-02-29",
])("DayPicker dates round-trip losslessly for %s", (day) => {
  expect(pickerDay(pickerDate(day))).toBe(day);
  const dayNumber = Number(day.slice(-2));
  expect(fullDayLabel(day)).toMatch(new RegExp(`^${dayNumber} `));
});

test("events group by the exact civil date without sorting or dropping completed events", () => {
  const make = (
    task_id: string,
    event_time: string | null,
    event_date = "2026-10-25",
  ): CalendarEvent => ({
    task_id,
    title: task_id,
    event_date,
    event_time,
    status: task_id === "first" ? "done" : "open",
    event_description: null,
    parent_id: null,
    author_id: "author",
    assignee_id: null,
    assignee_name: null,
  });
  const ordered = [
    make("first", null),
    make("same-time-b", "06:00:00"),
    make("same-time-a", "06:00:00"),
  ];
  const dates = eventsByDay([...ordered, make("tomorrow", null, "2026-10-26")]);
  expect(dates.get("2026-10-25")).toEqual(ordered);
  expect(dates.get("2026-10-26")).toHaveLength(1);
  expect(dates.get("2026-10-24")).toBeUndefined();
});

test("event keys isolate session generations, scopes and inclusive-exclusive month ranges", () => {
  const session = {
    generation: "first",
    user: { id: "mine", name: "", email: "", avatar_url: null, csrf_token: "" },
  };
  expect(eventQueryKey(session, "my", "2026-12-01")).toEqual([
    "workspace",
    "first",
    "events",
    "my",
    "2026-12-01",
    "2027-01-01",
  ]);
  expect(eventQueryKey(session, "all", "2026-12-01")).not.toEqual(
    eventQueryKey(session, "my", "2026-12-01"),
  );
  expect(
    eventQueryKey({ ...session, generation: "later" }, "my", "2026-12-01"),
  ).not.toEqual(eventQueryKey(session, "my", "2026-12-01"));
  expect(eventQueryKey(session, "my", "2027-01-01")).not.toEqual(
    eventQueryKey(session, "my", "2026-12-01"),
  );
});

test("reveal verifies the full path iteratively, including a root and a moved deep task", () => {
  const tasks = Array.from({ length: 1101 }, (_, n) => ({
    id: `task-${n}`,
    parent_id: n > 0 ? `task-${n - 1}` : null,
  })) as TreeTask[];
  const path = tasks.slice(0, -1).map(({ id }) => id);
  expect(matchesAncestorPath(tasks, "task-0", [])).toBe(true);
  expect(matchesAncestorPath([...tasks].reverse(), "task-1100", path)).toBe(
    true,
  );
  expect(matchesAncestorPath(tasks, "task-1100", path.slice(1))).toBe(false);
  expect(matchesAncestorPath(tasks.slice(1), "task-1100", path)).toBe(false);
  tasks[1100]!.parent_id = "task-0";
  expect(matchesAncestorPath(tasks, "task-1100", path)).toBe(false);
  expect(matchesAncestorPath(tasks, "task-1100", ["task-0"])).toBe(true);
});
