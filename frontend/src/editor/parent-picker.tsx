import { useId, useMemo, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Search,
} from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { listTasks } from "../api/generated/client";
import { Button } from "../components/ui/button";
import { sessionRequest, taskListKey, type Session } from "../query";
import { ErrorNotice } from "../task-ui";
import { visibleRows } from "../tree-data";
import { parentChoices, parentPath } from "./parent-data";

export function ParentPicker({
  session,
  value,
  onChange,
  excludedId,
  disabled,
  inputId,
}: {
  session: Session;
  value: string;
  onChange: (id: string) => void;
  excludedId?: string;
  disabled: boolean;
  inputId: string;
}) {
  const client = useQueryClient();
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const candidates = useQuery({
    queryKey: [...taskListKey(session), "all"],
    queryFn: ({ signal }) =>
      listTasks({ scope: "all" }, sessionRequest(client, session, signal)),
    enabled: open || !!value,
  });
  const { safe, byId } = useMemo(() => {
    const safe = parentChoices(candidates.data ?? [], excludedId);
    return { safe, byId: new Map(safe.map(({ task }) => [task.id, task])) };
  }, [candidates.data, excludedId]);
  const term = search.trim().toLocaleLowerCase("ru");
  const rows = term
    ? safe.filter(({ task }) =>
        task.title.toLocaleLowerCase("ru").includes(term),
      )
    : visibleRows(
        safe.map(({ task }) => task),
        expanded,
      );

  function choose(id: string) {
    onChange(id);
    setOpen(false);
    setSearch("");
    document.getElementById(inputId)?.focus();
  }

  return (
    <>
      <Button
        id={inputId}
        type="button"
        variant="outline"
        className="editor-picker-trigger"
        disabled={disabled}
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen(!open)}
      >
        <span>
          {value
            ? parentPath(byId, value) || "Текущая родительская задача"
            : "Без родителя · корневой проект"}
        </span>
        {open ? (
          <ChevronUp aria-hidden="true" />
        ) : (
          <ChevronDown aria-hidden="true" />
        )}
      </Button>
      {open && !disabled && (
        <div id={listId} className="editor-parent-picker">
          <div className="editor-search">
            <Search size={16} aria-hidden="true" />
            <input
              type="search"
              aria-label="Поиск по названию задачи"
              placeholder="Поиск по названию"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
          <Button
            variant="ghost"
            type="button"
            className="editor-parent-root"
            onClick={() => choose("")}
            aria-pressed={!value}
          >
            Без родителя {value === "" && <Check aria-hidden="true" />}
          </Button>
          {candidates.isPending && <p role="status">Загружаем проекты…</p>}
          {candidates.isError && (
            <ErrorNotice
              error={candidates.error}
              retry={() => {
                void candidates.refetch();
              }}
            />
          )}
          {candidates.isSuccess && rows.length === 0 && (
            <p role="status">
              {term ? "Совпадений нет." : "Нет доступных задач."}
            </p>
          )}
          <ul
            aria-label="Доступные родительские задачи"
            className="editor-parent-list"
          >
            {rows.map(({ task, branch, depth }) => (
              <li key={task.id} className={`depth-${Math.min(4, depth)}`}>
                {branch && !term && (
                  <button
                    type="button"
                    className="editor-branch"
                    aria-expanded={expanded.has(task.id)}
                    aria-label={`${expanded.has(task.id) ? "Свернуть" : "Развернуть"}: ${task.title}`}
                    onClick={() =>
                      setExpanded((old) => {
                        const next = new Set(old);
                        if (next.has(task.id)) next.delete(task.id);
                        else next.add(task.id);
                        return next;
                      })
                    }
                  >
                    {expanded.has(task.id) ? (
                      <ChevronDown size={16} />
                    ) : (
                      <ChevronRight size={16} />
                    )}
                  </button>
                )}
                <button
                  type="button"
                  aria-pressed={value === task.id}
                  className="editor-parent-choice"
                  onClick={() => choose(task.id)}
                >
                  <span>{term ? parentPath(byId, task.id) : task.title}</span>
                  {value === task.id && <Check size={16} aria-hidden="true" />}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}
