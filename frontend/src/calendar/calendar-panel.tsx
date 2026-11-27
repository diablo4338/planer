import { createContext, use, useId, useMemo, type ComponentProps } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight } from "lucide-react";
import {
  DayButton,
  DayPicker,
  Weekdays,
  type DayButtonProps,
} from "react-day-picker";
import { ru } from "react-day-picker/locale";
import "react-day-picker/style.css";
import { listEvents } from "../api/generated/client";
import type { CalendarEvent, TaskScope } from "../api/generated/models";
import { Button } from "../components/ui/button";
import { sessionRequest, type Session } from "../query";
import { OwnershipText } from "../ownership-text";
import { taskOwnership, type Ownership } from "../task-ownership";
import { ErrorNotice, Status } from "../task-ui";
import { displayWallTime } from "../task-utils";
import {
  dayLabel,
  fullDayLabel,
  monthLabel,
  monthRange,
  offsetMonth,
  pickerDate,
  pickerDay,
  selectDay,
  selectMonth,
  workspaceToday,
  presentationZone,
  type CalendarSelection,
} from "./dates";
import { eventQueryKey, eventsByDay } from "./events";
import "./calendar.css";

const DayEvents = createContext<ReadonlyMap<string, readonly Ownership[]>>(
  new Map(),
);
const plural = new Intl.PluralRules("ru");
const countLabel = (count: number) => {
  const group = plural.select(count);
  return `${count} ${group === "one" ? "событие" : group === "few" ? "события" : "событий"}`;
};

function CalendarDayButton(props: DayButtonProps) {
  const dates = use(DayEvents);
  const events = props.modifiers.outside
    ? undefined
    : dates.get(pickerDay(props.day.date));
  const mine = events?.includes("mine");
  const other = events?.includes("other");
  const date = fullDayLabel(pickerDay(props.day.date));
  const description = [
    props.modifiers.today ? "Сегодня" : "",
    date,
    props.modifiers.selected ? "выбрано" : "",
    events?.length ? countLabel(events.length) : "",
    mine ? "мои" : "",
    other ? "других участников" : "",
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <DayButton
      {...props}
      aria-label={description}
      title={description}
      aria-current={props.modifiers.today ? "date" : undefined}
    >
      <span>{props.children}</span>
      {events?.length ? (
        <span aria-hidden="true" className="calendar-marker">
          {mine && (
            <span className="calendar-marker-dot" data-ownership="mine" />
          )}
          {other && (
            <span className="calendar-marker-dot" data-ownership="other" />
          )}
          {events.length > 1 && (events.length > 9 ? "9+" : events.length)}
        </span>
      ) : null}
    </DayButton>
  );
}

function CalendarWeekdays(props: ComponentProps<typeof Weekdays>) {
  return (
    <thead>
      <tr {...props} />
    </thead>
  );
}
const dayComponents = {
  DayButton: CalendarDayButton,
  Weekdays: CalendarWeekdays,
};
const noEvents: CalendarEvent[] = [];

export function CalendarPanel({
  scope,
  session,
  selection,
  onSelection,
  onEvent,
  taskNames,
}: {
  scope: TaskScope;
  session: Session;
  selection: CalendarSelection;
  onSelection: (value: CalendarSelection) => void;
  onEvent: (event: CalendarEvent) => void;
  taskNames: ReadonlyMap<string, string>;
}) {
  const client = useQueryClient();
  const id = useId();
  const { month, day } = selection;
  const query = useQuery({
    queryKey: eventQueryKey(session, scope, month),
    queryFn: ({ signal }) =>
      listEvents(
        { ...monthRange(month), scope },
        sessionRequest(client, session, signal),
      ),
  });
  const events = query.data ?? noEvents;
  const grouped = useMemo(() => eventsByDay(events), [events]);
  const markers = useMemo(
    () =>
      new Map(
        Array.from(grouped, ([date, dayEvents]) => [
          date,
          dayEvents.map((event) => taskOwnership(event, session.user.id)),
        ]),
      ),
    [grouped, session.user.id],
  );
  const selected = grouped.get(day) ?? noEvents;
  const label = monthLabel(month);

  return (
    <div className="calendar-panel">
      <div className="calendar-heading">
        <h2 id={`${id}-month`} aria-live="polite">
          {label}
        </h2>
        <div className="calendar-controls">
          <Button
            type="button"
            variant="ghost"
            className="calendar-today"
            onClick={() => onSelection(selectDay(workspaceToday()))}
          >
            Сегодня
          </Button>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label="Предыдущий месяц"
            onClick={() =>
              onSelection(selectMonth(selection, offsetMonth(month, -1)))
            }
          >
            <ChevronLeft aria-hidden="true" />
          </Button>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label="Следующий месяц"
            onClick={() =>
              onSelection(selectMonth(selection, offsetMonth(month, 1)))
            }
          >
            <ChevronRight aria-hidden="true" />
          </Button>
        </div>
      </div>
      <DayEvents value={markers}>
        <DayPicker
          className="workspace-calendar-grid"
          aria-label={label}
          mode="single"
          required
          locale={ru}
          timeZone={presentationZone}
          weekStartsOn={1}
          hideNavigation
          showOutsideDays
          month={pickerDate(month)}
          today={pickerDate(workspaceToday())}
          selected={pickerDate(day)}
          components={dayComponents}
          onMonthChange={(next) =>
            onSelection(selectMonth(selection, pickerDay(next)))
          }
          onSelect={(next) => onSelection(selectDay(pickerDay(next)))}
        />
      </DayEvents>
      <section className="calendar-day-list" aria-labelledby={`${id}-day`}>
        <div className="calendar-list-heading">
          <h3 id={`${id}-day`} aria-live="polite">
            {dayLabel(day)}
          </h3>
          {query.isFetching && query.data && (
            <span role="status" className="refresh-status">
              Обновляем…
            </span>
          )}
        </div>
        {query.isPending && (
          <p role="status" className="calendar-message">
            Загружаем события…
          </p>
        )}
        {query.isError && (
          <ErrorNotice
            error={query.error}
            retry={() => {
              void query.refetch();
            }}
          />
        )}
        {query.isSuccess && !selected.length && (
          <p className="calendar-message">
            {events.length
              ? "На этот день событий нет."
              : "В этом месяце нет событий."}
          </p>
        )}
        {selected.length > 0 && (
          <ul className="calendar-events">
            {selected.map((event) => {
              const ownership = taskOwnership(event, session.user.id);
              const parent = event.parent_id
                ? taskNames.get(event.parent_id)
                : undefined;
              return (
                <li key={event.task_id}>
                  <button
                    className="calendar-event"
                    type="button"
                    aria-haspopup="dialog"
                    data-ownership={ownership}
                    onClick={() => onEvent(event)}
                  >
                    <span className="calendar-event-meta">
                      <span>
                        {event.event_time ? (
                          <time dateTime={event.event_time}>
                            {displayWallTime(event.event_time)}
                          </time>
                        ) : (
                          <span>Весь день</span>
                        )}
                        {parent && <span> · {parent}</span>}
                      </span>
                      <Status status={event.status} />
                    </span>
                    <span className="calendar-event-title">{event.title}</span>
                    <OwnershipText task={event} ownership={ownership} />
                    {event.event_description && (
                      <span className="calendar-event-description">
                        {event.event_description}
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
