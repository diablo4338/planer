import { useMemo } from "react";
import {
  CalendarDays,
  ChevronDown,
  ChevronRight,
  ListTree,
} from "lucide-react";
import type { TaskScope, TreeTask } from "./api/generated/models";
import { OwnershipText } from "./ownership-text";
import { taskOwnership } from "./task-ownership";
import { Status } from "./task-ui";
import { visibleRows } from "./tree-data";

export function TaskTree({
  tasks,
  scope = "my",
  expanded,
  selected,
  revealed,
  onRevealRow,
  userId,
  onToggle,
  onSelect,
}: {
  tasks: readonly TreeTask[];
  scope?: TaskScope;
  expanded: readonly string[];
  selected: string | null;
  revealed?: string;
  onRevealRow?: (node: HTMLLIElement | null) => void;
  userId: string;
  onToggle: (id: string) => void;
  onSelect: (id: string) => void;
}) {
  const expandedSet = useMemo(() => new Set(expanded), [expanded]);
  const rows = useMemo(
    () => visibleRows(tasks, expandedSet),
    [tasks, expandedSet],
  );
  if (!rows.length) {
    return (
      <div className="empty-task-state">
        <ListTree aria-hidden="true" size={24} />
        <h2>Задач пока нет</h2>
        {scope === "my" && <p>Попробуйте переключиться на «Все».</p>}
      </div>
    );
  }
  return (
    <ul className="task-list" aria-label="Проекты и задачи">
      {rows.map(({ task, depth, branch }) => {
        const open = expandedSet.has(task.id);
        const ownership = taskOwnership(task, userId);
        return (
          <li
            key={task.id}
            id={`task-row-${task.id}`}
            ref={task.id === revealed ? onRevealRow : undefined}
            className={`task-item depth-${Math.min(depth, 4)}`}
          >
            <div
              className="task-row"
              data-ownership={ownership}
              data-root={depth === 0}
              data-selected={task.id === selected}
              data-revealed={task.id === revealed}
            >
              {branch ? (
                <button
                  type="button"
                  className="expand-task"
                  aria-label={`${open ? "Свернуть" : "Развернуть"}: ${task.title}`}
                  aria-expanded={open}
                  onClick={() => onToggle(task.id)}
                >
                  {open ? (
                    <ChevronDown aria-hidden="true" />
                  ) : (
                    <ChevronRight aria-hidden="true" />
                  )}
                </button>
              ) : (
                <span className="leaf-spacer" aria-hidden="true" />
              )}
              <button
                type="button"
                className="select-task"
                aria-current={task.id === selected ? "true" : undefined}
                aria-haspopup="dialog"
                onClick={() => onSelect(task.id)}
              >
                <span className="task-identification">
                  <span className="task-primary">
                    <span className="task-title" title={task.title}>
                      {task.title}
                    </span>
                    {task.has_event && (
                      <span className="task-event" title="Есть событие">
                        <CalendarDays size={14} aria-hidden="true" />
                        <span className="sr-only">Есть событие</span>
                      </span>
                    )}
                    {!task.matches_scope && (
                      <>
                        <span
                          className="task-context"
                          aria-hidden="true"
                          title="Родительская задача для контекста"
                        >
                          Ветка
                        </span>
                        <span className="sr-only">
                          Родительская задача для контекста
                        </span>
                      </>
                    )}
                  </span>
                  <OwnershipText task={task} ownership={ownership} />
                </span>
                <Status status={task.status} compact />
                {depth > 0 && (
                  <span className="sr-only">Уровень {depth + 1}</span>
                )}
              </button>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
