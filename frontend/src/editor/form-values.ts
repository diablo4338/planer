import { z } from "zod";
import type {
  CreateTask,
  TaskDetails,
  UpdateTask,
} from "../api/generated/models";

export const fields = [
  "title",
  "description",
  "parent_id",
  "assignee_id",
  "event_date",
  "event_time",
  "event_description",
] as const;
type Field = (typeof fields)[number];

export const labels = {
  title: "Название",
  description: "Описание задачи",
  parent_id: "Родительская задача",
  assignee_id: "Ответственный",
  event_date: "Дата",
  event_time: "Время (необязательно)",
  event_description: "Описание события",
} satisfies Record<Field, string>;

const length = (value: string) => [...value].length;
const plainText = (limit: number) =>
  z
    .string()
    .refine(
      (value) => !value.includes("\0"),
      "Удалите недопустимый нулевой символ.",
    )
    .refine(
      (value) => length(value) <= limit,
      `Максимум ${limit.toLocaleString("ru")} символов.`,
    );
const optionalId = z.union([
  z.literal(""),
  z.uuid("Выберите значение из списка."),
]);

export const formSchema = z
  .object({
    title: plainText(200).refine(
      (value) => value.length > 0,
      "Введите название.",
    ),
    description: plainText(20000),
    parent_id: optionalId,
    assignee_id: optionalId,
    event_date: z.union([
      z.literal(""),
      z.iso.date("Укажите действительную дату."),
    ]),
    event_time: z.union([
      z.literal(""),
      z
        .string()
        .regex(
          /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,6})?)?$/,
          "Укажите местное время в формате ЧЧ:ММ.",
        ),
    ]),
    event_description: plainText(20000),
  })
  .superRefine((values, ctx) => {
    if (values.event_date) return;
    for (const field of ["event_time", "event_description"] as const) {
      if (values[field])
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: "Сначала выберите дату события.",
        });
    }
  });

export type Values = z.infer<typeof formSchema>;

export function normalize(values: Values): Values {
  return {
    ...values,
    title: values.title.trim(),
    event_time: values.event_time
      .trim()
      .replace(/(\.\d*?[1-9])0+$/, "$1")
      .replace(/\.0+$/, "")
      .replace(/^(\d\d:\d\d):00$/, "$1"),
  };
}

export function defaults(task?: TaskDetails, parent = ""): Values {
  return normalize({
    title: task?.title ?? "",
    description: task?.description ?? "",
    parent_id: task?.parent_id ?? parent,
    assignee_id: task?.assignee_id ?? "",
    event_date: task?.event_date ?? "",
    event_time: task?.event_time ?? "",
    event_description: task?.event_description ?? "",
  });
}

export function allowedFields(task?: TaskDetails) {
  if (!task) return new Set<Field>(fields);
  return new Set(
    fields.filter((field) =>
      field === "assignee_id"
        ? task.permissions.can_assign
        : task.permissions.editable_fields.includes(field),
    ),
  );
}

export function changes(
  values: Values,
  initial: Values,
  allowed: ReadonlySet<Field>,
) {
  const normalized = normalize(values);
  return fields.filter(
    (field) => allowed.has(field) && normalized[field] !== initial[field],
  );
}

export function patch(
  values: Values,
  initial: Values,
  allowed: ReadonlySet<Field>,
  version: number,
): UpdateTask {
  const normalized = normalize(values);
  const result: UpdateTask = { expected_version: version };
  for (const field of changes(normalized, initial, allowed)) {
    if (
      !normalized.event_date &&
      (field === "event_time" || field === "event_description")
    )
      continue;
    result[field] = normalized[field] || null;
  }
  return result;
}

export function creation(id: string, values: Values): CreateTask {
  const normalized = normalize(values);
  const { title, ...optional } = normalized;
  return {
    id,
    title,
    description: optional.description || null,
    parent_id: optional.parent_id || null,
    assignee_id: optional.assignee_id || null,
    event_date: optional.event_date || null,
    event_time: optional.event_time || null,
    event_description: optional.event_description || null,
  };
}
