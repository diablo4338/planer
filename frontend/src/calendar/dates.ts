import { TZDate } from "react-day-picker";

const defaultZone = "Europe/Berlin";
function validZone(value?: string) {
  if (!value) return defaultZone;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value }).format(0);
    return value;
  } catch {
    return defaultZone;
  }
}

const workspaceZone = validZone(import.meta.env.VITE_WORKSPACE_TIMEZONE);
// A fixed-offset grid can represent any civil day, including dates a region skipped.
export const presentationZone = "Etc/GMT-1";

const civilFormatter = (timeZone: string) =>
  new Intl.DateTimeFormat("en", {
    timeZone,
    calendar: "iso8601",
    numberingSystem: "latn",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
const workspaceDay = civilFormatter(workspaceZone);
const monthFormatter = new Intl.DateTimeFormat("ru", {
  timeZone: presentationZone,
  month: "long",
  year: "numeric",
});
const dayFormatter = new Intl.DateTimeFormat("ru", {
  timeZone: presentationZone,
  day: "numeric",
  month: "long",
});
const fullDayFormatter = new Intl.DateTimeFormat("ru", {
  timeZone: presentationZone,
  dateStyle: "long",
});

export type CalendarSelection = { month: string; day: string };
const pad = (number: number) => String(number).padStart(2, "0");
const civil = (year: number, month: number, day: number) =>
  `${String(year).padStart(4, "0")}-${pad(month)}-${pad(day)}`;
const parts = (value: string) =>
  value.split("-").map(Number) as [number, number, number];

export function workspaceToday(now = new Date(), timeZone = workspaceZone) {
  const date = (
    timeZone === workspaceZone ? workspaceDay : civilFormatter(timeZone)
  ).formatToParts(now);
  const part = (name: string) =>
    Number(date.find(({ type }) => type === name)?.value);
  return civil(part("year"), part("month"), part("day"));
}

export function selectDay(day: string): CalendarSelection {
  return { month: `${day.slice(0, 7)}-01`, day };
}

function lastDay(year: number, month: number) {
  if (month === 2)
    return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

export function selectMonth(selection: CalendarSelection, month: string) {
  const [year, monthNumber] = parts(month);
  const [, , selectedDay] = parts(selection.day);
  return selectDay(
    civil(year, monthNumber, Math.min(selectedDay, lastDay(year, monthNumber))),
  );
}

export function offsetMonth(value: string, offset: number) {
  const [year, month] = parts(value);
  const index = year * 12 + month - 1 + offset;
  return civil(Math.floor(index / 12), (((index % 12) + 12) % 12) + 1, 1);
}

export function monthRange(first: string) {
  return { from: first, to: offsetMonth(first, 1) };
}

// The resulting Date is solely a grid coordinate. API dates stay as strings.
export function pickerDate(value: string) {
  const [year, month, day] = parts(value);
  const date = new TZDate(
    year < 100 ? 2000 : year,
    month - 1,
    day,
    12,
    presentationZone,
  );
  if (year < 100) date.setFullYear(year);
  return date;
}

export function pickerDay(value: Date) {
  return civil(value.getFullYear(), value.getMonth() + 1, value.getDate());
}

export function monthLabel(value: string) {
  const label = monthFormatter.format(pickerDate(value));
  return label.charAt(0).toLocaleUpperCase("ru") + label.slice(1);
}

export const dayLabel = (value: string) =>
  dayFormatter.format(pickerDate(value));
export const fullDayLabel = (value: string) =>
  fullDayFormatter.format(pickerDate(value));
