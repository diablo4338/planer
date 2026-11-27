import { useEffect, useId, useRef, useState } from "react";
import { CalendarDays, ChevronDown, X } from "lucide-react";
import { DayPicker } from "react-day-picker";
import { ru } from "react-day-picker/locale";
import "react-day-picker/style.css";
import type { UserBrief } from "../api/generated/models";
import { Button } from "../components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu";
import { displayDate } from "../task-utils";
import {
  pickerDate,
  pickerDay,
  workspaceToday,
  presentationZone,
} from "../calendar/dates";
import { ErrorNotice } from "../task-ui";
import { formSchema } from "./form-values";

export function AssigneePicker({
  id,
  value,
  onChange,
  users,
  viewer,
  loading,
  error,
  retry,
  disabled,
}: {
  id: string;
  value: string;
  onChange: (id: string) => void;
  users: UserBrief[];
  viewer: string;
  loading: boolean;
  error: unknown;
  retry: () => void;
  disabled: boolean;
}) {
  const current = users.find((user) => user.id === value);
  const currentName = value
    ? (current?.name ??
      (loading || error ? "Текущий ответственный" : "Пользователь недоступен"))
    : "Без ответственного";
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            id={id}
            variant="outline"
            disabled={disabled}
            type="button"
            className="editor-picker-trigger"
          >
            <span>{currentName}</span>
            <ChevronDown aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          className="editor-assignee-menu"
          aria-label="Доступные ответственные"
        >
          <DropdownMenuRadioGroup
            value={value || "none"}
            onValueChange={(next) => onChange(next === "none" ? "" : next)}
          >
            <DropdownMenuRadioItem value="none">
              Без ответственного
            </DropdownMenuRadioItem>
            {users.map((user) => (
              <DropdownMenuRadioItem value={user.id} key={user.id}>
                {user.name}
                {user.id === viewer ? " (я)" : ""}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      {loading && (
        <p role="status" className="muted">
          Загружаем пользователей…
        </p>
      )}
      {!!error && <ErrorNotice error={error} retry={retry} />}
      {!loading && !error && !users.length && (
        <p className="muted">Нет доступных пользователей.</p>
      )}
      {value && !current && !loading && !error && (
        <p className="muted">
          Текущее назначение сохранится, пока вы его не измените. Пользователь
          недоступен для новых назначений.
        </p>
      )}
    </>
  );
}

export function EventDatePicker({
  id,
  value,
  onChange,
  onClear,
  canClear,
  disabled,
}: {
  id: string;
  value: string;
  onChange: (date: string) => void;
  onClear: () => void;
  canClear: boolean;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const panel = useId();
  const anchor =
    value && formSchema.shape.event_date.safeParse(value).success
      ? pickerDate(value)
      : undefined;
  const picker = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open) picker.current?.scrollIntoView?.({ block: "nearest" });
  }, [open]);
  return (
    <>
      <div className="editor-date-actions">
        <Button
          id={id}
          type="button"
          variant="outline"
          className="editor-picker-trigger"
          disabled={disabled}
          aria-expanded={open}
          aria-controls={panel}
          onClick={() => setOpen(!open)}
        >
          <span>{anchor ? displayDate(value) : value || "Выбрать дату"}</span>
          <CalendarDays aria-hidden="true" />
        </Button>
        {canClear && !disabled && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Удалить дату события"
            onClick={() => {
              onClear();
              setOpen(false);
            }}
          >
            <X aria-hidden="true" />
          </Button>
        )}
      </div>
      {open && !disabled && (
        <div id={panel} ref={picker} className="editor-date-picker">
          <input
            type="text"
            placeholder="ГГГГ-ММ-ДД"
            aria-label="Введите дату события"
            value={value}
            onChange={(event) => onChange(event.target.value)}
          />
          <DayPicker
            mode="single"
            required
            locale={ru}
            timeZone={presentationZone}
            today={pickerDate(workspaceToday())}
            weekStartsOn={1}
            defaultMonth={anchor}
            selected={anchor}
            onSelect={(day) => {
              onChange(pickerDay(day));
              setOpen(false);
              document.getElementById(id)?.focus();
            }}
          />
        </div>
      )}
    </>
  );
}
