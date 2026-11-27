import {
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type Ref,
} from "react";
import { useForm, useWatch, type FieldErrors } from "react-hook-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarDays, X } from "lucide-react";
import { createTask, getTask, updateTask } from "../api/generated/client";
import type {
  CreateTask,
  ErrorResponse,
  TaskDetails,
  UpdateTask,
  UserBrief,
} from "../api/generated/models";
import { ApiError, SessionChangedError } from "../api/request";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "../components/ui/dialog";
import {
  errorMessage,
  isCurrent,
  needsSessionRefresh,
  sessionRequest,
  sessionWorkspaceKey,
  taskListKey,
  type Session,
} from "../query";
import { ErrorNotice } from "../task-ui";
import { AssigneePicker, EventDatePicker } from "./field-pickers";
import {
  allowedFields,
  changes,
  creation,
  defaults,
  formSchema,
  labels,
  normalize,
  patch,
  type Values,
} from "./form-values";
import { ParentPicker } from "./parent-picker";

export type EditorMode =
  | { kind: "create"; parentId?: string; parentTitle?: string }
  | { kind: "edit"; taskId: string };
export type EditorHandle = { navigate: (next: () => void) => void };
type Props = {
  mode: EditorMode;
  session: Session;
  users: UserBrief[];
  usersLoading: boolean;
  usersError: unknown;
  retryUsers: () => void;
  close: () => void;
  openCalendar?: () => void;
  onSaved: (task: TaskDetails, next?: () => void) => void;
  restoreFocus: () => void;
  ref: Ref<EditorHandle>;
};
type Operation =
  | { kind: "create"; body: CreateTask }
  | { kind: "edit"; taskId: string; body: UpdateTask };
type Intent = { kind: "leave" | "reload" | "abandon"; run: () => void };

function codeOf(error: unknown) {
  return error instanceof ApiError
    ? (error.body as ErrorResponse | null)?.error?.code
    : undefined;
}

function formError(error: unknown, mode: EditorMode) {
  switch (codeOf(error)) {
    case "assignee_ineligible":
      return "Этот пользователь больше недоступен для назначения. Выберите другого или снимите назначение.";
    case "invalid_task":
      return "Сервер отклонил данные. Проверьте родительскую задачу и поля события.";
    case "invalid_request":
      return "Сервер отклонил поля формы. Проверьте введённые значения.";
    case "task_forbidden":
      return "Права на задачу изменились. Проверьте текущую версию, прежде чем продолжить.";
    case "task_conflict":
      return mode.kind === "edit"
        ? "Задачу изменили в другом месте. Черновик сохранён."
        : "Идентификатор этой попытки уже используется. Начните новую попытку явно.";
    case "transaction_conflict":
      return "Сервер отменил сохранение из-за параллельного изменения. Повторите действие.";
    default:
      return errorMessage(error);
  }
}

export function TaskEditor(props: Props) {
  const { mode, session, close, restoreFocus } = props;
  const client = useQueryClient();
  const editorId = useId();
  const taskId = mode.kind === "edit" ? mode.taskId : undefined;
  const source = useQuery({
    queryKey: [...sessionWorkspaceKey(session), "editor-source", editorId],
    queryFn: ({ signal }) =>
      getTask(taskId!, sessionRequest(client, session, signal)),
    enabled: !!taskId,
    refetchOnWindowFocus: false,
    gcTime: 0,
  });

  if (!taskId || source.data)
    return <EditorForm {...props} task={source.data} />;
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
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          restoreFocus();
        }}
      >
        <div className="details-header">
          <div>
            <DialogTitle>Редактирование задачи</DialogTitle>
            <DialogDescription className="sr-only">
              Загрузка данных задачи
            </DialogDescription>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Закрыть форму"
            onClick={close}
          >
            <X />
          </Button>
        </div>
        <div className="details-body">
          {source.isError ? (
            <ErrorNotice
              error={source.error}
              retry={() => {
                void source.refetch();
              }}
            />
          ) : (
            <p role="status">Загружаем задачу…</p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function EditorForm({
  mode,
  session,
  users,
  usersLoading,
  usersError,
  retryUsers,
  task,
  close,
  openCalendar,
  onSaved,
  restoreFocus,
  ref,
}: Props & { task?: TaskDetails }) {
  const client = useQueryClient();
  const formId = useId();
  const [source, setSource] = useState(task);
  const [id, setId] = useState(() =>
    mode.kind === "create" ? crypto.randomUUID() : "",
  );
  const [initial, setInitial] = useState(() =>
    defaults(task, mode.kind === "create" ? mode.parentId : undefined),
  );
  const [intent, setIntent] = useState<Intent | null>(null);
  const intentRef = useRef<Intent | null>(null);
  const busy = useRef(false);
  const [frozen, setFrozen] = useState<CreateTask | null>(null);
  const [uuidConflict, setUuidConflict] = useState(false);
  const [unavailableAssignee, setUnavailableAssignee] = useState<string | null>(
    null,
  );
  const [failure, setFailure] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [latest, setLatest] = useState<TaskDetails | null>(null);
  const [checking, setChecking] = useState(false);
  const [eventRemoved, setEventRemoved] = useState(false);
  const [reviewFailed, setReviewFailed] = useState(false);
  const closeButton = useRef<HTMLButtonElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);

  const {
    register,
    setValue,
    handleSubmit,
    reset,
    control,
    formState: { errors },
  } = useForm<Values>({
    defaultValues: initial,
    resolver: (input) => {
      const validated = formSchema.safeParse(normalize(input));
      if (validated.success) return { values: validated.data, errors: {} };
      const problems: FieldErrors<Values> = {};
      for (const issue of validated.error.issues) {
        const field = issue.path[0] as keyof Values;
        problems[field] ??= { type: "validation", message: issue.message };
      }
      return { values: {}, errors: problems };
    },
  });
  const values = { ...initial, ...useWatch({ control }) };
  const allowed = allowedFields(source);
  const dirty = !!frozen || changes(values, initial, allowed).length > 0;
  const canSave =
    allowed.size > 0 &&
    (mode.kind === "create" || dirty) &&
    !conflict &&
    !uuidConflict;
  const contentAllowed = [...allowed].some((field) => field !== "assignee_id");
  const primaryField = allowed.has("title") ? "title" : "assignee_id";
  const title =
    mode.kind === "edit"
      ? contentAllowed
        ? "Редактирование задачи"
        : allowed.has("assignee_id")
          ? "Назначение ответственного"
          : "Просмотр задачи"
      : values.parent_id
        ? "Новая подзадача"
        : "Новый проект";
  const mutation = useMutation({
    mutationKey: [...sessionWorkspaceKey(session), "task-form", formId],
    networkMode: "always",
    mutationFn: (operation: Operation) =>
      operation.kind === "create"
        ? createTask(operation.body, sessionRequest(client, session))
        : updateTask(
            operation.taskId,
            operation.body,
            sessionRequest(client, session),
          ),
  });

  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  function setNavigation(next: Intent | null) {
    intentRef.current = next;
    setIntent(next);
  }

  function navigate(next: () => void) {
    if (busy.current || intentRef.current || !isCurrent(client, session))
      return;
    if (dirty) setNavigation({ kind: "leave", run: next });
    else next();
  }
  useImperativeHandle(ref, () => ({ navigate }));

  async function reviewServer() {
    if (!source || !isCurrent(client, session)) return;
    setChecking(true);
    setReviewFailed(false);
    try {
      const result = await client.fetchQuery({
        queryKey: [...sessionWorkspaceKey(session), "editor-review", formId],
        queryFn: ({ signal }) =>
          getTask(source.id, sessionRequest(client, session, signal)),
        staleTime: 0,
        gcTime: 0,
      });
      if (isCurrent(client, session)) setLatest(result);
    } catch {
      if (isCurrent(client, session)) setReviewFailed(true);
    } finally {
      if (isCurrent(client, session)) setChecking(false);
    }
  }

  function reload() {
    if (!latest) return;
    const baseline = defaults(latest);
    reset(baseline);
    setInitial(baseline);
    setSource(latest);
    setLatest(null);
    setConflict(false);
    setFailure(null);
    setEventRemoved(false);
  }

  async function persist(operation: Operation) {
    setFailure(null);
    try {
      const saved = await mutation.mutateAsync(operation);
      if (!isCurrent(client, session)) return;
      const baseline = defaults(saved);
      reset(baseline);
      setInitial(baseline);
      setFrozen(null);
      const next = intentRef.current?.run;
      setNavigation(null);
      onSaved(saved, next);
    } catch (error) {
      if (
        !isCurrent(client, session) ||
        needsSessionRefresh(error) ||
        error instanceof SessionChangedError
      )
        return;
      if (codeOf(error) === "assignee_ineligible") {
        setUnavailableAssignee(operation.body.assignee_id ?? null);
        retryUsers();
      }
      if (codeOf(error) === "invalid_task")
        void client.invalidateQueries({
          queryKey: [...taskListKey(session), "all"],
        });
      const uncertain = !(error instanceof ApiError) || error.status >= 500;
      if (operation.kind === "create" && uncertain) {
        setFrozen(operation.body);
        setFailure(
          "Сервер мог сохранить задачу. Повторите ту же попытку с теми же данными или явно откажитесь от неё.",
        );
        return;
      }
      if (operation.kind === "create") {
        setFrozen(null);
        setUuidConflict(codeOf(error) === "task_conflict");
      }
      if (
        operation.kind === "edit" &&
        (codeOf(error) === "task_conflict" ||
          codeOf(error) === "task_forbidden")
      ) {
        setConflict(true);
        void reviewServer();
      }
      setFailure(
        uncertain
          ? "Результат сохранения неизвестен. Черновик сохранён. При повторном сохранении сервер проверит исходную версию."
          : formError(error, mode),
      );
    }
  }

  async function save() {
    if (busy.current || !canSave || !isCurrent(client, session)) return;
    busy.current = true;
    const continueAfter = intentRef.current;
    if (continueAfter) setIntent(null);
    try {
      if (frozen) await persist({ kind: "create", body: frozen });
      else
        await handleSubmit(async (validated) => {
          if (source) {
            const body = patch(validated, initial, allowed, source.version);
            if (Object.keys(body).length > 1)
              await persist({ kind: "edit", taskId: source.id, body });
          } else
            await persist({ kind: "create", body: creation(id, validated) });
        })();
    } finally {
      busy.current = false;
      if (intentRef.current === continueAfter) setNavigation(null);
    }
  }

  function removeEvent() {
    setEventRemoved(
      !!(
        values.event_time ||
        values.event_description ||
        initial.event_time ||
        initial.event_description
      ),
    );
    setValue("event_date", "", { shouldValidate: true });
    setValue("event_time", "", { shouldValidate: true });
    setValue("event_description", "", { shouldValidate: true });
  }

  function abandon() {
    setId(crypto.randomUUID());
    setFrozen(null);
    setUuidConflict(false);
    setFailure(null);
  }

  function inputId(field: keyof Values) {
    return `${formId}-${field}`;
  }
  function fieldError(field: keyof Values) {
    const message = errors[field]?.message;
    return message ? (
      <p
        id={`${inputId(field)}-error`}
        className="editor-field-error"
        role="alert"
      >
        {message}
      </p>
    ) : null;
  }
  function inputProps(field: keyof Values) {
    return {
      id: inputId(field),
      "aria-invalid": !!errors[field],
      "aria-describedby": errors[field] ? `${inputId(field)}-error` : undefined,
    };
  }
  const disabled = mutation.isPending || !!frozen;
  const leave = () => navigate(close);

  return (
    <>
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) leave();
        }}
      >
        <DialogContent
          className="details-panel editor-panel"
          onPointerDownOutside={(event) => {
            event.preventDefault();
            leave();
          }}
          showCloseButton={false}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (
              document.getElementById(inputId(primaryField)) ??
              closeButton.current
            )?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            restoreFocus();
          }}
        >
          <div className="details-header">
            <div>
              <DialogTitle>{title}</DialogTitle>
              <DialogDescription className="detail-type">
                {mode.kind === "create"
                  ? values.parent_id
                    ? values.parent_id === mode.parentId && mode.parentTitle
                      ? `Родительская задача — ${mode.parentTitle}`
                      : "Задача будет добавлена в выбранную ветку."
                    : "Задача станет корневым проектом."
                  : contentAllowed
                    ? "Изменение данных задачи"
                    : allowed.has("assignee_id")
                      ? "Можно изменить только назначение."
                      : "Редактирование больше недоступно."}
              </DialogDescription>
              {dirty && (
                <p className="editor-dirty" role="status">
                  Есть несохранённые изменения
                </p>
              )}
            </div>
            <div className="editor-header-actions">
              {openCalendar && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Открыть календарь"
                  disabled={mutation.isPending}
                  onClick={openCalendar}
                >
                  <CalendarDays aria-hidden="true" />
                </Button>
              )}
              <Button
                ref={closeButton}
                type="button"
                variant="ghost"
                size="icon"
                aria-label="Закрыть форму"
                onClick={leave}
              >
                <X aria-hidden="true" />
              </Button>
            </div>
          </div>
          <form
            className="editor-form"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
            noValidate
          >
            <div className="details-body editor-body">
              {failure && (
                <p className="editor-alert" role="alert">
                  {failure}
                </p>
              )}
              {conflict && (
                <section
                  className="editor-review"
                  aria-label="Текущая версия на сервере"
                >
                  <h3>Текущая версия на сервере</h3>
                  {checking && (
                    <p role="status">Загружаем актуальные данные…</p>
                  )}
                  {reviewFailed && (
                    <p role="alert">Не удалось получить версию с сервера.</p>
                  )}
                  {latest && (
                    <>
                      <p>
                        {latest.title} · версия {latest.version}
                      </p>
                      {latest.description && (
                        <p className="task-description">{latest.description}</p>
                      )}
                      <p>
                        {latest.permissions.editable_fields.length
                          ? "Доступно изменение полей."
                          : latest.permissions.can_assign
                            ? "Доступно только изменение назначения."
                            : "Редактирование больше недоступно."}
                      </p>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() =>
                          setNavigation({ kind: "reload", run: reload })
                        }
                      >
                        Загрузить версию сервера…
                      </Button>
                    </>
                  )}
                  {!checking && (
                    <Button
                      type="button"
                      variant="ghost"
                      onClick={() => {
                        void reviewServer();
                      }}
                    >
                      Обновить версию сервера
                    </Button>
                  )}
                </section>
              )}
              {(frozen || uuidConflict) && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() =>
                    setNavigation({ kind: "abandon", run: abandon })
                  }
                >
                  {frozen ? "Отказаться от попытки…" : "Начать новую попытку…"}
                </Button>
              )}
              <fieldset disabled={disabled} className="editor-fields">
                <div className="editor-field">
                  <label htmlFor={inputId("title")}>
                    {labels.title}
                    {allowed.has("title") && " *"}
                  </label>
                  <input
                    {...register("title")}
                    {...inputProps("title")}
                    required={allowed.has("title")}
                    readOnly={!allowed.has("title")}
                  />
                  {fieldError("title")}
                </div>
                {contentAllowed && (
                  <div className="editor-field">
                    <label htmlFor={inputId("parent_id")}>
                      {labels.parent_id}
                    </label>
                    <ParentPicker
                      session={session}
                      inputId={inputId("parent_id")}
                      value={values.parent_id}
                      onChange={(value) =>
                        setValue("parent_id", value, { shouldValidate: true })
                      }
                      excludedId={source?.id}
                      disabled={!allowed.has("parent_id") || disabled}
                    />
                    {fieldError("parent_id")}
                  </div>
                )}
                <div className="editor-field">
                  <label htmlFor={inputId("description")}>
                    {labels.description}
                  </label>
                  <textarea
                    {...register("description")}
                    {...inputProps("description")}
                    rows={3}
                    readOnly={!allowed.has("description")}
                  />
                  {fieldError("description")}
                </div>
                {allowed.has("assignee_id") && (
                  <div className="editor-field">
                    <label htmlFor={inputId("assignee_id")}>
                      {labels.assignee_id}
                    </label>
                    <AssigneePicker
                      id={inputId("assignee_id")}
                      users={users.filter(
                        (candidate) => candidate.id !== unavailableAssignee,
                      )}
                      viewer={session.user.id}
                      loading={usersLoading}
                      error={usersError}
                      retry={retryUsers}
                      value={values.assignee_id}
                      onChange={(value) =>
                        setValue("assignee_id", value, { shouldValidate: true })
                      }
                      disabled={disabled}
                    />
                    {fieldError("assignee_id")}
                  </div>
                )}
                {contentAllowed && (
                  <section
                    className="editor-event"
                    aria-labelledby={`${formId}-event`}
                  >
                    <h3 id={`${formId}-event`}>Событие</h3>
                    <div className="editor-event-grid">
                      <div className="editor-field">
                        <label htmlFor={inputId("event_date")}>
                          {labels.event_date}
                        </label>
                        <EventDatePicker
                          id={inputId("event_date")}
                          value={values.event_date}
                          onChange={(value) => {
                            setValue("event_date", value, {
                              shouldValidate: true,
                            });
                            if (value) setEventRemoved(false);
                          }}
                          canClear={
                            !!(
                              values.event_date ||
                              values.event_time ||
                              values.event_description
                            )
                          }
                          onClear={removeEvent}
                          disabled={disabled || !allowed.has("event_date")}
                        />
                        {fieldError("event_date")}
                      </div>
                      <div className="editor-field">
                        <label htmlFor={inputId("event_time")}>
                          {labels.event_time}
                        </label>
                        <input
                          {...register("event_time")}
                          {...inputProps("event_time")}
                          placeholder="ЧЧ:ММ"
                          readOnly={!allowed.has("event_time")}
                          disabled={!values.event_date}
                        />
                        {fieldError("event_time")}
                      </div>
                    </div>
                    {values.event_date && !values.event_time && (
                      <p className="muted">Без времени — на весь день.</p>
                    )}
                    {eventRemoved && (
                      <p className="editor-dirty" role="status">
                        При сохранении время и описание события будут удалены.
                      </p>
                    )}
                    <div className="editor-field">
                      <label htmlFor={inputId("event_description")}>
                        {labels.event_description}
                      </label>
                      <textarea
                        {...register("event_description")}
                        {...inputProps("event_description")}
                        rows={2}
                        readOnly={!allowed.has("event_description")}
                        disabled={!values.event_date}
                      />
                      {fieldError("event_description")}
                    </div>
                  </section>
                )}
              </fieldset>
            </div>
            <footer className="editor-footer">
              <Button
                type="button"
                variant="outline"
                disabled={mutation.isPending}
                onClick={leave}
              >
                Отмена
              </Button>
              <Button type="submit" disabled={mutation.isPending || !canSave}>
                {mutation.isPending
                  ? "Сохраняем…"
                  : frozen
                    ? "Повторить попытку"
                    : "Сохранить"}
              </Button>
            </footer>
          </form>
        </DialogContent>
      </Dialog>
      {intent && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setNavigation(null);
          }}
        >
          <DialogContent
            showCloseButton={false}
            className="editor-confirm"
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              confirmButton.current?.focus();
            }}
          >
            <DialogTitle>
              {intent.kind === "leave"
                ? "Несохранённые изменения"
                : intent.kind === "reload"
                  ? "Заменить черновик?"
                  : "Начать новую попытку?"}
            </DialogTitle>
            <DialogDescription>
              {frozen
                ? "Предыдущая попытка могла создать задачу. Если начать новую, может появиться дубликат."
                : intent.kind === "reload"
                  ? "Серверная версия заменит все изменения в форме."
                  : "Вы можете сохранить черновик, выйти без сохранения или вернуться к форме."}
            </DialogDescription>
            <div className="editor-confirm-actions">
              <Button
                ref={confirmButton}
                type="button"
                variant="outline"
                onClick={() => setNavigation(null)}
              >
                Продолжить редактирование
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setNavigation(null);
                  intent.run();
                }}
              >
                {intent.kind === "leave"
                  ? "Отбросить изменения"
                  : intent.kind === "reload"
                    ? "Заменить черновик"
                    : "Начать новую попытку"}
              </Button>
              {intent.kind === "leave" && (
                <Button
                  type="button"
                  disabled={!canSave}
                  onClick={() => {
                    void save();
                  }}
                >
                  Сохранить и продолжить
                </Button>
              )}
            </div>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
