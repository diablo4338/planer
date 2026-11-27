import type { CalendarEvent, TaskScope } from "../api/generated/models";
import { sessionWorkspaceKey, type Session } from "../query";
import { monthRange } from "./dates";

export const eventQueryRoot = (session: Session) =>
  [...sessionWorkspaceKey(session), "events"] as const;

export const eventQueryKey = (
  session: Session,
  scope: TaskScope,
  month: string,
) => {
  const { from, to } = monthRange(month);
  return [...eventQueryRoot(session), scope, from, to] as const;
};

export function eventsByDay(events: readonly CalendarEvent[]) {
  const dates = new Map<string, CalendarEvent[]>();
  for (const event of events) {
    const day = dates.get(event.event_date);
    if (day) day.push(event);
    else dates.set(event.event_date, [event]);
  }
  return dates;
}
