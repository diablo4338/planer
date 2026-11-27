import { useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarDays, ChevronRight, Pencil, Plus, X } from "lucide-react";
import { toast } from "sonner";
import {
  getTask,
  getTaskAncestors,
  transitionTask,
} from "./api/generated/client";
import type { TaskDetails, TaskStatus } from "./api/generated/models";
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
  const userName = (id: string) => people.get(id) ?? "Пользователь недоступен";

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent
        className="details-panel"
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
            <DialogDescription className="detail-type">
              {task?.parent_id ? "Задача" : "Карточка задачи"}
            </DialogDescription>
            <DialogTitle>{task?.title ?? previewTitle ?? "Задача"}</DialogTitle>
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
              <section className="detail-section">
                <div className="detail-status-line">
                  <Status status={task.status} />
                  {detail.isFetching && (
                    <span role="status" className="refresh-status">
                      Обновляем…
                    </span>
                  )}
                </div>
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
              </section>
              <section className="detail-section">
                <h3>Описание</h3>
                {task.description ? (
                  <p className="task-description">{task.description}</p>
                ) : (
                  <p className="muted">Без описания</p>
                )}
              </section>
              <dl className="task-facts detail-section">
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
              {peopleError && (
                <ErrorNotice error={peopleError} retry={retryPeople} />
              )}
              <section className="detail-section">
                <h3 className="event-heading">
                  <CalendarDays size={17} aria-hidden="true" />
                  Событие
                </h3>
                {task.event_date ? (
                  <>
                    <p>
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
                      <p className="task-description">
                        {task.event_description}
                      </p>
                    )}
                  </>
                ) : (
                  <p className="muted">Без события</p>
                )}
              </section>
              <div className="editor-footer detail-edit-actions">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => createChild(task)}
                >
                  <Plus aria-hidden="true" />
                  Подзадача
                </Button>
                {(task.permissions.can_assign ||
                  task.permissions.editable_fields.length > 0) && (
                  <Button type="button" onClick={() => edit(task.id)}>
                    <Pencil aria-hidden="true" />
                    Изменить
                  </Button>
                )}
              </div>
              {task.permissions.allowed_transitions.some(
                (target) => target !== task.status,
              ) && (
                <section className="detail-section status-actions">
                  <h3>Изменить статус</h3>
                  <div>
                    {task.permissions.allowed_transitions
                      .filter((target) => target !== task.status)
                      .map((target) => (
                        <Button
                          key={target}
                          variant="outline"
                          disabled={transition.isPending || detail.isFetching}
                          onClick={() => {
                            if (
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
                      ))}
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
      </DialogContent>
    </Dialog>
  );
}
