import type { TaskStatus } from "./api/generated/models";
export { fullDayLabel as displayDate } from "./calendar/dates";

export const taskText: Record<TaskStatus, string> = {
  open: "Открыта",
  in_progress: "В работе",
  done: "Готова",
};

const timestamp = new Intl.DateTimeFormat("ru", {
  dateStyle: "medium",
  timeStyle: "short",
});
export const displayTimestamp = (value: string) =>
  timestamp.format(new Date(value));
export const displayWallTime = (value: string) =>
  value.endsWith(":00") ? value.slice(0, 5) : value;
