import { useId, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CalendarDays,
  ChevronRight,
  FileText,
  Info,
  ListTree,
  Pencil,
  Plus,
  X,
} from "lucide-react";
import { toast } from "sonner";
import {
  getTask,
  getTaskAncestors,
  transitionTask,
} from "./api/generated/client";
import type { TaskDetails, TaskStatus, TreeTask } from "./api/generated/models";
import { Button } from "./components/ui/button";
import { eventQueryRoot } from "./calendar/events";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "./components/ui/dialog";
import { Skeleton } from "./components/ui/skeleton";
import {
  isCurrent,
  isStatus,
  needsSessionRefresh,
  sessionRequest,
  sessionWorkspaceKey,
  taskListKey,
  type Session,
} from "./query";
import { ErrorNotice, Status } from "./task-ui";
import {
  displayDate,
  displayTimestamp,
  displayWallTime,
  taskText,
} from "./task-utils";

export function TaskDetailsPanel({
  taskId,
  session,
  previewTitle,
  taskNames,
  subtasks,
  openSubtask,
  people,
  peopleError,
  retryPeople,
  close,
  edit,
  createChild,
  restoreFocus,
}: {
  taskId: string;
  session: Session;
  previewTitle?: string;
  taskNames: ReadonlyMap<string, string>;
  subtasks: readonly TreeTask[];
  openSubtask: (id: string) => void;
  people: ReadonlyMap<string, string>;
  peopleError?: unknown;
  retryPeople: () => void;
  close: () => void;
  edit: (id: string) => void;
  createChild: (task: TaskDetails) => void;
  restoreFocus: () => void;
}) {
  const client = useQueryClient();
  const closeButton = useRef<HTMLButtonElement>(null);
  const statusHeading = useId();
  const key = [...sessionWorkspaceKey(session), "task", taskId] as const;
  const mutationKey = [
    ...sessionWorkspaceKey(session),
    "transition",
    taskId,
  ] as const;
  const detail = useQuery({
    queryKey: key,
    queryFn: ({ signal }) =>
      getTask(taskId, sessionRequest(client, session, signal)),
  });
  const path = useQuery({
    queryKey: [...sessionWorkspaceKey(session), "ancestors", taskId],
    queryFn: ({ signal }) =>
      getTaskAncestors(taskId, sessionRequest(client, session, signal)),
    enabled: !!detail.data,
  });
  function refreshLists() {
    return client.invalidateQueries({ queryKey: taskListKey(session) });
  }
  const transition = useMutation({
    mutationKey,
    mutationFn: ({
      target_status,
      expected_version,
    }: {
      target_status: TaskStatus;
      expected_version: number;
    }) =>
      transitionTask(
        taskId,
        { target_status, expected_version },
        sessionRequest(client, session),
      ),
    onSuccess: async (updated) => {
      if (!isCurrent(client, session)) return;
      await client.cancelQueries({ queryKey: key, exact: true });
      if (!isCurrent(client, session)) return;
      client.setQueryData(key, updated);
      await Promise.all([
        refreshLists(),
        client.invalidateQueries({ queryKey: eventQueryRoot(session) }),
      ]);
      if (isCurrent(client, session)) toast.success("Статус обновлён");
    },
    onError: async (error) => {
      if (!isCurrent(client, session) || needsSessionRefresh(error)) return;
      if (
        isStatus(error, 409) ||
        isStatus(error, 403) ||
        isStatus(error, 404)
      ) {
        await Promise.all([
          client.invalidateQueries({ queryKey: key }),
          refreshLists(),
        ]);
      }
    },
  });
  const task =
    detail.isError && isStatus(detail.error, 404) ? undefined : detail.data;
  const canEdit =
    task &&
    (task.permissions.can_assign ||
      task.permissions.editable_fields.length > 0);
  const canTransition = task?.permissions.allowed_transitions.some(
    (target) => target !== task.status,
  );
  const userName = (id: string) => people.get(id) ?? "Пользователь недоступен";

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent
        className="details-panel task-details-panel"
        showCloseButton={false}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          closeButton.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          restoreFocus();
        }}
      >
        <div className="details-header">
          <div className="min-w-0">
            <DialogDescription className="sr-only">
              {task?.parent_id ? "Задача" : "Карточка задачи"}
            </DialogDescription>
            <DialogTitle>{task?.title ?? previewTitle ?? "Задача"}</DialogTitle>
            {task && (
              <div className="detail-status-line">
                <Status status={task.status} />
                {detail.isFetching && (
                  <span role="status" className="refresh-status">
                    Обновляем…
                  </span>
                )}
              </div>
            )}
          </div>
          <Button
            ref={closeButton}
            size="icon"
            variant="ghost"
            aria-label="Закрыть задачу"
            onClick={close}
          >
            <X aria-hidden="true" />
          </Button>
        </div>
        <div className="details-body">
          {detail.isPending && (
            <div
              className="detail-skeleton"
              role="status"
              aria-label="Загружаем задачу"
            >
              <Skeleton className="h-5 w-32 motion-reduce:animate-none" />
              <Skeleton className="h-24 motion-reduce:animate-none" />
              <Skeleton className="h-16 motion-reduce:animate-none" />
            </div>
          )}
          {detail.isError && (
            <ErrorNotice
              error={detail.error}
              retry={() => {
                void detail.refetch();
              }}
            />
          )}
          {task && (
            <>
              {path.isPending && <p className="muted">Загружаем путь…</p>}
              {path.isError && (
                <ErrorNotice
                  error={path.error}
                  retry={() => {
                    void path.refetch();
                  }}
                />
              )}
              {path.data && path.data.length > 0 && (
                <nav className="task-path" aria-label="Путь к задаче">
                  <ol>
                    {path.data.map((ancestor) => (
                      <li key={ancestor}>
                        <span>
                          {taskNames.get(ancestor) ?? "Родительская задача"}
                        </span>
                        <ChevronRight size={14} aria-hidden="true" />
                      </li>
                    ))}
                    <li aria-current="page">{task.title}</li>
                  </ol>
                </nav>
              )}
              {task.description?.trim() && (
                <section className="detail-section">
                  <h3>
                    <FileText aria-hidden="true" />
                    Описание
                  </h3>
                  <p className="task-description">{task.description}</p>
                </section>
              )}
              <section className="detail-section">
                <h3>
                  <Info aria-hidden="true" />
                  Сведения о задаче
                </h3>
                <dl className="task-facts">
                  <div>
                    <dt>Автор</dt>
                    <dd>{userName(task.author_id)}</dd>
                  </div>
                  <div>
                    <dt>Ответственный</dt>
                    <dd>
                      {task.assignee_id
                        ? userName(task.assignee_id)
                        : "Не назначен"}
                    </dd>
                  </div>
                  <div>
                    <dt>Создана</dt>
                    <dd>
                      <time dateTime={task.created_at}>
                        {displayTimestamp(task.created_at)}
                      </time>
                    </dd>
                  </div>
                  <div>
                    <dt>Изменена</dt>
                    <dd>
                      <time dateTime={task.updated_at}>
                        {displayTimestamp(task.updated_at)}
                      </time>
                    </dd>
                  </div>
                </dl>
                {peopleError !== undefined && (
                  <ErrorNotice error={peopleError} retry={retryPeople} />
                )}
              </section>
              {task.event_date && (
                <section className="detail-section detail-event">
                  <h3>
                    <CalendarDays aria-hidden="true" />
                    Событие
                  </h3>
                  <p className="detail-event-time">
                    <time dateTime={task.event_date}>
                      {displayDate(task.event_date)}
                    </time>
                    {task.event_time && (
                      <>
                        {" "}
                        ·{" "}
                        <time dateTime={task.event_time}>
                          {displayWallTime(task.event_time)}
                        </time>
                      </>
                    )}
                  </p>
                  {task.event_description && (
                    <p className="task-description">{task.event_description}</p>
                  )}
                </section>
              )}
              <section className="detail-section">
                <div className="detail-subtasks-heading">
                  <h3>
                    <ListTree aria-hidden="true" />
                    Подзадачи
                  </h3>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => createChild(task)}
                  >
                    <Plus aria-hidden="true" />
                    Добавить подзадачу
                  </Button>
                </div>
                {subtasks.length > 0 && (
                  <ul className="detail-subtasks">
                    {subtasks.map((child) => (
                      <li key={child.id}>
                        <Button
                          type="button"
                          variant="ghost"
                          onClick={() => openSubtask(child.id)}
                        >
                          <span>{child.title}</span>
                          <Status status={child.status} />
                          <ChevronRight aria-hidden="true" />
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
              {canTransition && (
                <section className="detail-section status-actions">
                  <h3 id={statusHeading}>Изменить статус</h3>
                  <div
                    className="detail-status-segments"
                    role="group"
                    aria-labelledby={statusHeading}
                  >
                    {(["open", "in_progress", "done"] as const).map(
                      (target) => {
                        const selected = target === task.status;
                        const unavailable =
                          transition.isPending ||
                          detail.isFetching ||
                          !task.permissions.allowed_transitions.includes(
                            target,
                          );
                        return (
                          <Button
                            key={target}
                            type="button"
                            variant={selected ? "default" : "ghost"}
                            aria-pressed={selected}
                            aria-disabled={!selected && unavailable}
                            onClick={() => {
                              if (
                                selected ||
                                unavailable ||
                                !isCurrent(client, session) ||
                                client.isMutating({ mutationKey })
                              )
                                return;
                              transition.mutate({
                                target_status: target,
                                expected_version: task.version,
                              });
                            }}
                          >
                            {taskText[target]}
                          </Button>
                        );
                      },
                    )}
                  </div>
                  {transition.isPending && (
                    <p role="status" className="muted">
                      Сохраняем статус…
                    </p>
                  )}
                </section>
              )}
              {transition.isError && <ErrorNotice error={transition.error} />}
            </>
          )}
        </div>
        {canEdit && (
          <footer className="detail-action-bar">
            <Button type="button" onClick={() => edit(task.id)}>
              <Pencil aria-hidden="true" />
              Изменить
            </Button>
          </footer>
        )}
      </DialogContent>
    </Dialog>
  );
}
