import { expect, test } from "vitest";
import type { TaskDetails, TreeTask } from "../api/generated/models";
import {
  allowedFields,
  changes,
  creation,
  defaults,
  fields,
  formSchema,
  normalize,
  patch,
} from "./form-values";
import { parentChoices, parentPath } from "./parent-data";

const id = "c07fb11f-4320-1234-9000-5075be56e221";
const parent = "8e8807f0-747d-43f7-9492-026df4c91990";
const assignee = "048e810a-903d-49cc-9701-b3af4c8bba2a";
const full = new Set(fields);
const row = (id: string, parent_id: string | null): TreeTask => ({
  id,
  parent_id,
  title: id,
  author_id: assignee,
  assignee_id: null,
  assignee_name: null,
  status: "open",
  version: 1,
  created_at: "",
  updated_at: "",
  has_event: false,
  matches_scope: true,
});
const task: TaskDetails = {
  ...row(id, parent),
  title: "Название",
  assignee_id: assignee,
  description: "Описание",
  event_date: "2026-10-25",
  event_time: "14:30:00",
  event_description: "Подробности",
  permissions: {
    editable_fields: [...fields.filter((field) => field !== "assignee_id")],
    can_assign: true,
    allowed_transitions: [],
  },
};

test("trimmed Unicode titles and plain text limits match backend validation", () => {
  expect(
    formSchema.safeParse(normalize({ ...defaults(), title: "  " })).success,
  ).toBe(false);
  expect(
    formSchema.safeParse(
      normalize({ ...defaults(), title: "  " + "🚲".repeat(200) + "  " }),
    ).success,
  ).toBe(true);
  expect(
    formSchema.safeParse({ ...defaults(), title: "а".repeat(201) }).success,
  ).toBe(false);
  expect(
    formSchema.safeParse({
      ...defaults(),
      title: "Задача",
      description: " ".repeat(20001),
    }).success,
  ).toBe(false);
  expect(
    formSchema.safeParse({
      ...defaults(task),
      title: "Задача",
      event_description: "а".repeat(20001),
    }).success,
  ).toBe(false);
  expect(
    formSchema.safeParse({
      ...defaults(),
      title: "Задача",
      description: "a\0b",
    }).success,
  ).toBe(false);
});

test("root, nested, unassigned, all-day and local-time creates keep API values", () => {
  expect(creation(id, { ...defaults(), title: "  Проект  " })).toEqual({
    id,
    title: "Проект",
    parent_id: null,
    assignee_id: null,
    description: null,
    event_date: null,
    event_time: null,
    event_description: null,
  });
  expect(
    creation(id, { ...defaults(task), assignee_id: "", event_time: "" }),
  ).toMatchObject({
    parent_id: parent,
    assignee_id: null,
    event_date: "2026-10-25",
    event_time: null,
  });
  expect(creation(id, defaults(task))).toMatchObject({
    parent_id: parent,
    assignee_id: assignee,
    event_date: "2026-10-25",
    event_time: "14:30",
  });
});

test.each(["event_time", "event_description"] as const)(
  "%s requires a date",
  (field) => {
    expect(
      formSchema.safeParse({
        ...defaults(task),
        event_date: "",
        event_time: "",
        event_description: "",
        [field]: "14:30",
      }).success,
    ).toBe(false);
  },
);

test("local wall times reject offset input and keep fractional precision", () => {
  expect(
    formSchema.safeParse({ ...defaults(task), event_time: "14:30+01:00" })
      .success,
  ).toBe(false);
  expect(
    formSchema.safeParse({ ...defaults(task), event_time: "14:30:22.123456" })
      .success,
  ).toBe(true);
  expect(
    normalize({ ...defaults(task), event_time: "14:30:00.120000" }).event_time,
  ).toBe("14:30:00.12");
});

test("PATCH omits unchanged and unavailable references and sends null for explicit removals", () => {
  const original = defaults(task);
  expect(
    patch({ ...original, title: " Изменено " }, original, full, 8),
  ).toEqual({ expected_version: 8, title: "Изменено" });
  expect(
    patch(
      {
        ...original,
        description: "",
        parent_id: "",
        assignee_id: "",
        event_date: "",
        event_time: "",
        event_description: "",
      },
      original,
      full,
      8,
    ),
  ).toEqual({
    expected_version: 8,
    description: null,
    parent_id: null,
    assignee_id: null,
    event_date: null,
  });
  expect(
    patch(
      { ...original, event_time: "", event_description: "" },
      original,
      full,
      8,
    ),
  ).toEqual({
    expected_version: 8,
    event_time: null,
    event_description: null,
  });
  expect(
    changes(
      { ...original, title: " Название ", event_time: "14:30:00.000000" },
      original,
      full,
    ),
  ).toEqual([]);
  const legacyEmpty = defaults({ ...task, description: "" });
  expect(
    patch({ ...legacyEmpty, title: "Изменено" }, legacyEmpty, full, 8),
  ).toEqual({ expected_version: 8, title: "Изменено" });
});

test("assignment-only permission comes from the original task and excludes submitted content", () => {
  const original = defaults(task);
  const assignOnly = allowedFields({
    ...task,
    permissions: { ...task.permissions, editable_fields: [] },
  });
  expect([...assignOnly]).toEqual(["assignee_id"]);
  expect(
    patch(
      { ...original, assignee_id: "", title: "Запрещено" },
      original,
      assignOnly,
      9,
    ),
  ).toEqual({ expected_version: 9, assignee_id: null });
  expect(
    allowedFields({
      ...task,
      permissions: {
        editable_fields: [],
        can_assign: false,
        allowed_transitions: [],
      },
    }).size,
  ).toBe(0);
});

test("parent selection excludes self and all descendants without limiting depth", () => {
  const chain = Array.from({ length: 1101 }, (_, index) =>
    row(`N${index}`, index === 0 ? null : `N${index - 1}`),
  );
  const independent = row("Соседний проект", null);
  const all = [...[...chain].reverse(), independent];
  const candidates = parentChoices(all, "N2");
  expect(candidates.map(({ task }) => task.id)).toEqual([
    "N0",
    "N1",
    independent.id,
  ]);
  const fullPath = parentPath(
    new Map(all.map((task) => [task.id, task])),
    "N1100",
  );
  expect(fullPath.split(" › ")).toHaveLength(1101);
  expect(fullPath).toMatch(/^N0 › N1 .* › N1100$/);
});
