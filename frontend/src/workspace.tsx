import {
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CalendarDays,
  X,
  ChevronDown,
  ListTree,
  LogOut,
  Moon,
  Sun,
  Monitor,
  Plus,
} from "lucide-react";
import { useStore } from "zustand";
import {
  getTaskAncestors,
  listAssignableUsers,
  listTasks,
} from "./api/generated/client";
import type {
  CalendarEvent,
  TaskDetails,
  TaskScope,
} from "./api/generated/models";
import { Button } from "./components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "./components/ui/dialog";
import {
  selectDay,
  workspaceToday,
  type CalendarSelection,
} from "./calendar/dates";
import { eventQueryRoot } from "./calendar/events";
import { matchesAncestorPath } from "./calendar/reveal-path";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./components/ui/dropdown-menu";
import { Skeleton } from "./components/ui/skeleton";
import {
  isCurrent,
  sessionRequest,
  sessionWorkspaceKey,
  taskListKey,
  type Session,
} from "./query";
import type { EditorHandle, EditorMode } from "./editor/task-editor";
import { TaskDetailsPanel } from "./task-details";
import { TaskTree } from "./task-tree";
import { ErrorNotice } from "./task-ui";
import { themes, type Theme } from "./theme";
import { toast } from "sonner";
import { createWorkspaceStore } from "./workspace-store";

const TaskEditor = lazy(() =>
  import("./editor/task-editor").then(({ TaskEditor }) => ({
    default: TaskEditor,
  })),
);

const CalendarPanel = lazy(() =>
  import("./calendar/calendar-panel").then(({ CalendarPanel }) => ({
    default: CalendarPanel,
  })),
);
const calendarLoading = (
  <p role="status" className="calendar-message">
    Загружаем календарь…
  </p>
);

const mobileLayout = "(max-width: 1023px)";
function subscribeLayout(onChange: () => void) {
  const media = window.matchMedia(mobileLayout);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}
const isMobileLayout = () => window.matchMedia(mobileLayout).matches;

type RevealTarget = { id: string; title: string; source: "event" | "saved" };

type ThemeProps = { theme: Theme; setTheme: (theme: Theme) => void };
const themeIcons = { light: Sun, dark: Moon, system: Monitor };

export function ThemeOptions({ theme, setTheme }: ThemeProps) {
  return (
    <>
      <DropdownMenuLabel>Тема оформления</DropdownMenuLabel>
      <DropdownMenuRadioGroup
        value={theme}
        onValueChange={(value) => setTheme(value as Theme)}
      >
        {(Object.keys(themes) as Theme[]).map((name) => {
          const Icon = themeIcons[name];
          return (
            <DropdownMenuRadioItem key={name} value={name}>
              <Icon aria-hidden="true" />
              {themes[name]}
            </DropdownMenuRadioItem>
          );
        })}
      </DropdownMenuRadioGroup>
    </>
  );
}

export function Workspace({
  session,
  theme,
  logout,
  logoutPending,
  authWarning,
}: {
  session: Session;
  theme: ThemeProps;
  logout: () => void;
  logoutPending: boolean;
  authWarning: boolean;
}) {
  const client = useQueryClient();
  const { user, generation } = session;
  const [store] = useState(() => createWorkspaceStore(user.id));
  const scope = useStore(store, (state) => state.scope);
  const expanded = useStore(store, (state) => state.expanded);
  const selected = useStore(store, (state) => state.selected);
  const tab = useStore(store, (state) => state.tab);
  const mobile = useSyncExternalStore(
    subscribeLayout,
    isMobileLayout,
    () => false,
  );
  const showCalendar = !mobile || tab === "calendar";
  const main = useRef<HTMLElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const editorOpener = useRef<HTMLElement | null>(null);
  const calendarOpener = useRef<HTMLElement | null>(null);
  const [editor, setEditor] = useState<EditorMode | null>(null);
  const editorHandle = useRef<EditorHandle>(null);
  const editorEntry = useRef<{
    familyPlanEditor: boolean;
    familyPlanSession: string;
    familyPlanTask: string | null;
  } | null>(null);
  const afterEditorBack = useRef<(() => void) | null>(null);
  const navigationRevision = useRef(0);
  const [outside, setOutside] = useState<RevealTarget | null>(null);
  const [calendar, setCalendar] = useState(() => selectDay(workspaceToday()));
  const [editorCalendar, setEditorCalendar] = useState(false);
  const [revealFeedback, setRevealFeedback] = useState<{
    target: RevealTarget;
    error?: { value: unknown };
  } | null>(null);
  const [revealed, setRevealed] = useState<{
    id: string;
    revision: number;
  } | null>(null);
  const scrolledRevision = useRef(0);
  const tree = useQuery({
    queryKey: [...taskListKey(session), scope],
    queryFn: ({ signal }) =>
      listTasks({ scope }, sessionRequest(client, session, signal)),
  });
  const people = useQuery({
    queryKey: [...sessionWorkspaceKey(session), "users"],
    queryFn: ({ signal }) =>
      listAssignableUsers(sessionRequest(client, session, signal)),
  });
  const names = useMemo(() => {
    const map = new Map(people.data?.map(({ id, name }) => [id, name]));
    map.set(user.id, user.name);
    return map;
  }, [people.data, user.id, user.name]);
  const taskNames = useMemo(
    () => new Map(tree.data?.map(({ id, title }) => [id, title])),
    [tree.data],
  );

  useEffect(() => {
    function syncHistory(event?: PopStateEvent) {
      if (!isCurrent(client, session)) return;
      if (event && !afterEditorBack.current) {
        navigationRevision.current++;
        setRevealFeedback(null);
        setRevealed(null);
      }
      const entry = editorEntry.current;
      if (entry && !history.state?.familyPlanEditor) {
        // Restore the form entry while its guard decides whether Back can proceed.
        history.pushState(entry, "");
        setEditorCalendar(false);
        const back = () => {
          editorEntry.current = null;
          setEditor(null);
          history.back();
        };
        if (editorHandle.current) editorHandle.current.navigate(back);
        else back();
        return;
      }
      const id = history.state?.familyPlanTask;
      store
        .getState()
        .select(
          history.state?.familyPlanSession === generation &&
            typeof id === "string"
            ? id
            : null,
        );
      const proceed = afterEditorBack.current;
      afterEditorBack.current = null;
      proceed?.();
    }
    syncHistory();
    window.addEventListener("popstate", syncHistory);
    return () => window.removeEventListener("popstate", syncHistory);
  }, [client, session, store, generation]);

  useEffect(() => {
    if (!revealed) return;
    const timeout = window.setTimeout(() => setRevealed(null), 1800);
    return () => window.clearTimeout(timeout);
  }, [revealed]);

  function resetReveal() {
    navigationRevision.current++;
    setRevealFeedback(null);
    setRevealed(null);
  }

  function finishEditor(next?: () => void) {
    if (!isCurrent(client, session)) return;
    editorEntry.current = null;
    setEditorCalendar(false);
    setEditor(null);
    if (
      history.state?.familyPlanEditor &&
      history.state?.familyPlanSession === generation
    ) {
      afterEditorBack.current = next ?? null;
      history.back();
    } else next?.();
  }

  function navigate(next: () => void) {
    if (!isCurrent(client, session)) return;
    resetReveal();
    if (!editorEntry.current) next();
    else if (editorHandle.current)
      editorHandle.current.navigate(() => finishEditor(next));
    else finishEditor(next);
  }

  function startEditor(mode: EditorMode) {
    navigate(() => {
      toast.dismiss("task-form-save");
      const entry = {
        familyPlanEditor: true,
        familyPlanSession: generation,
        familyPlanTask: store.getState().selected,
      };
      editorOpener.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      editorEntry.current = entry;
      history.pushState(entry, "");
      setEditor(mode);
    });
  }

  function openTask(id: string, rememberOpener = true) {
    if (!isCurrent(client, session)) return;
    if (rememberOpener) {
      opener.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
    }
    const entry = { familyPlanTask: id, familyPlanSession: generation };
    if (
      history.state?.familyPlanSession === generation &&
      history.state?.familyPlanTask
    )
      history.replaceState(entry, "");
    else history.pushState(entry, "");
    store.getState().select(id);
  }

  function closeTask() {
    if (!isCurrent(client, session)) return;
    store.getState().select(null);
    if (
      history.state?.familyPlanSession === generation &&
      history.state?.familyPlanTask
    )
      history.back();
  }

  function clearSelection() {
    store.getState().select(null);
    if (
      history.state?.familyPlanSession === generation &&
      history.state?.familyPlanTask
    )
      history.replaceState(null, "");
  }

  function changeScope(next: TaskScope) {
    clearSelection();
    store.getState().setScope(next);
    setOutside(null);
  }

  function selectCalendar(next: CalendarSelection) {
    if (next.month === calendar.month && next.day === calendar.day) return;
    resetReveal();
    if (outside?.source === "event") setOutside(null);
    setCalendar(next);
  }

  function revealEvent(event: CalendarEvent) {
    navigate(() => {
      void reveal(
        { id: event.task_id, title: event.title, source: "event" },
        store.getState().scope,
      );
    });
  }

  async function reveal(target: RevealTarget, targetScope: TaskScope) {
    const { id, source } = target;
    const revision = ++navigationRevision.current;
    const current = () =>
      isCurrent(client, session) &&
      revision === navigationRevision.current &&
      store.getState().scope === targetScope &&
      !editorEntry.current;
    if (!current()) return;
    setOutside(null);
    if (source === "event") {
      if (store.getState().selected) clearSelection();
      setRevealFeedback({ target });
    }
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const listKey = [...taskListKey(session), targetScope] as const;
        const [, path] = await Promise.all([
          client.fetchQuery({
            queryKey: listKey,
            queryFn: ({ signal }) =>
              listTasks(
                { scope: targetScope },
                sessionRequest(client, session, signal),
              ),
            staleTime: 0,
          }),
          client.fetchQuery({
            queryKey: [...sessionWorkspaceKey(session), "ancestors", id],
            queryFn: ({ signal }) =>
              getTaskAncestors(id, sessionRequest(client, session, signal)),
            staleTime: 0,
          }),
        ]);
        if (!current()) return;
        const rows =
          client.getQueryData<Awaited<ReturnType<typeof listTasks>>>(listKey) ??
          [];
        const inScope = rows.some((row) => row.id === id && row.matches_scope);
        if (inScope && matchesAncestorPath(rows, id, path)) {
          setRevealFeedback(null);
          store.getState().expand(path);
          store.getState().setTab("tasks");
          setRevealed({ id, revision });
          openTask(id);
          return;
        }
        // The two reads are independent. Recheck once if a move or reassignment
        // could have made the snapshots disagree.
        if (attempt === 1 && !inScope && targetScope === "my") {
          if (source === "saved") clearSelection();
          setRevealFeedback(null);
          setOutside(target);
          return;
        }
      }
      throw new Error("Task hierarchy changed during reveal");
    } catch (error) {
      if (!current()) return;
      if (source === "event")
        setRevealFeedback({ target, error: { value: error } });
      else toast.error("Задача сохранена, но дерево не удалось обновить.");
    }
  }

  function revealRow(node: HTMLLIElement | null) {
    if (
      !node ||
      !revealed ||
      !isCurrent(client, session) ||
      revealed.revision !== navigationRevision.current ||
      revealed.revision === scrolledRevision.current
    )
      return;
    scrolledRevision.current = revealed.revision;
    opener.current = node.querySelector<HTMLButtonElement>(".select-task");
    node.scrollIntoView?.({ block: "nearest" });
  }

  function outsideNotice(target: RevealTarget) {
    return (
      <div className="workspace-notice outside-scope" role="status">
        <span>«{target.title}» вне текущего фильтра.</span>
        <Button
          type="button"
          variant="outline"
          onClick={() =>
            navigate(() => {
              changeScope("all");
              void reveal(target, "all");
            })
          }
        >
          Показать во всех задачах
        </Button>
      </div>
    );
  }

  function taskSaved(task: TaskDetails, next?: () => void) {
    if (!isCurrent(client, session)) return;
    const prefix = sessionWorkspaceKey(session);
    const key = [...prefix, "task", task.id] as const;
    void client.cancelQueries({ queryKey: key, exact: true });
    client.setQueryData(key, task);
    void client.invalidateQueries({ queryKey: [...prefix, "ancestors"] });
    void client.invalidateQueries({ queryKey: eventQueryRoot(session) });
    void client.invalidateQueries({ queryKey: taskListKey(session) });
    toast.success("Задача сохранена", { id: "task-form-save" });
    if (next) next();
    else
      finishEditor(() => {
        void reveal(
          { id: task.id, title: task.title, source: "saved" },
          store.getState().scope,
        );
      });
  }

  const eventNotice = (
    <>
      {outside?.source === "event" && outsideNotice(outside)}
      {revealFeedback &&
        (revealFeedback.error ? (
          <ErrorNotice
            error={revealFeedback.error.value}
            retry={() =>
              navigate(() => {
                void reveal(revealFeedback.target, store.getState().scope);
              })
            }
          />
        ) : (
          <p role="status" className="workspace-notice">
            Ищем задачу…
          </p>
        ))}
    </>
  );

  const visibleSelection =
    selected && (!tree.data || taskNames.has(selected)) ? selected : null;
  return (
    <div className="workspace" data-mobile-tab={tab}>
      <a className="skip-link" href="#main-content">
        Перейти к задачам
      </a>
      <header className="app-header">
        <h1>
          <span className="desktop-title" translate="no">
            Family Plan
          </span>
          <span className="mobile-title">
            {tab === "calendar" ? "Календарь" : "Задачи"}
          </span>
        </h1>
        <div className="scope-switch" role="group" aria-label="Область задач">
          {(["my", "all"] as const).map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={scope === value}
              onClick={() => navigate(() => changeScope(value))}
            >
              {value === "my" ? "Мои" : "Все"}
            </button>
          ))}
        </div>
        <div className="profile">
          <Button
            type="button"
            className="workspace-create"
            aria-label="Создать задачу"
            onClick={() => startEditor({ kind: "create" })}
          >
            <Plus aria-hidden="true" />
            <span>Задача</span>
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                size="icon"
                variant="ghost"
                className="profile-trigger"
                aria-label="Профиль и настройки"
              >
                <span className="profile-initial" aria-hidden="true">
                  {(user.name.trim()[0] || "F").toUpperCase()}
                </span>
                <ChevronDown
                  className="profile-chevron"
                  size={12}
                  aria-hidden="true"
                />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              className="profile-menu"
              align="end"
              sideOffset={8}
            >
              <DropdownMenuLabel className="profile-name">
                {user.name}
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              <ThemeOptions {...theme} />
              <DropdownMenuSeparator />
              <DropdownMenuItem
                disabled={logoutPending}
                onSelect={() => navigate(logout)}
              >
                <LogOut aria-hidden="true" />
                {logoutPending ? "Выходим…" : "Выйти"}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </header>
      <main
        className="workspace-body"
        id="main-content"
        tabIndex={-1}
        ref={main}
      >
        <section className="tree-section" aria-labelledby="tree-title">
          <div className="section-heading">
            <h2 id="tree-title">Проекты и задачи</h2>
            {tree.isFetching && tree.data && (
              <span className="refresh-status" role="status">
                Обновляем…
              </span>
            )}
          </div>
          {authWarning && (
            <p role="status" className="workspace-notice">
              Сеанс пока не удалось проверить. Повторим при подключении.
            </p>
          )}
          {outside?.source === "saved" && outsideNotice(outside)}
          {!showCalendar && eventNotice}
          {tree.isPending ? (
            <div
              className="tree-skeleton"
              role="status"
              aria-label="Загружаем задачи"
            >
              {[0, 1, 2, 3].map((row) => (
                <Skeleton
                  key={row}
                  className="h-11 motion-reduce:animate-none"
                />
              ))}
            </div>
          ) : null}
          {tree.isError && (
            <ErrorNotice
              error={tree.error}
              retry={() => {
                void tree.refetch();
              }}
            />
          )}
          {tree.data && (
            <TaskTree
              tasks={tree.data}
              scope={scope}
              userId={user.id}
              expanded={expanded}
              selected={visibleSelection}
              revealed={revealed?.id}
              onRevealRow={revealRow}
              onToggle={store.getState().toggle}
              onSelect={(id) => navigate(() => openTask(id))}
            />
          )}
        </section>
        <aside className="calendar-section" aria-label="Календарь">
          {showCalendar && eventNotice}
          {showCalendar && (
            <Suspense fallback={calendarLoading}>
              <CalendarPanel
                session={session}
                scope={scope}
                selection={calendar}
                onSelection={selectCalendar}
                onEvent={revealEvent}
                taskNames={taskNames}
              />
            </Suspense>
          )}
        </aside>
      </main>
      <nav className="mobile-nav" aria-label="Разделы">
        <button
          type="button"
          aria-current={tab === "tasks" ? "page" : undefined}
          onClick={() => navigate(() => store.getState().setTab("tasks"))}
        >
          <ListTree aria-hidden="true" />
          Задачи
        </button>
        <button
          type="button"
          aria-current={tab === "calendar" ? "page" : undefined}
          onClick={() => navigate(() => store.getState().setTab("calendar"))}
        >
          <CalendarDays aria-hidden="true" />
          Календарь
        </button>
      </nav>
      {visibleSelection && !editor && (
        <TaskDetailsPanel
          key={visibleSelection}
          taskId={visibleSelection}
          session={session}
          previewTitle={taskNames.get(visibleSelection)}
          taskNames={taskNames}
          subtasks={
            tree.data?.filter((task) => task.parent_id === visibleSelection) ??
            []
          }
          openSubtask={(id) => navigate(() => openTask(id, false))}
          people={names}
          peopleError={people.isError ? people.error : undefined}
          retryPeople={() => {
            void people.refetch();
          }}
          close={() => navigate(closeTask)}
          edit={(taskId) => startEditor({ kind: "edit", taskId })}
          createChild={(task) =>
            startEditor({
              kind: "create",
              parentId: task.id,
              parentTitle: task.title,
            })
          }
          restoreFocus={() => {
            if (opener.current?.isConnected) opener.current.focus();
            else main.current?.focus();
          }}
        />
      )}
      {editor && (
        <Suspense
          fallback={
            <p className="workspace-notice" role="status">
              Открываем форму…
            </p>
          }
        >
          <TaskEditor
            ref={editorHandle}
            mode={editor}
            session={session}
            users={people.data ?? []}
            usersLoading={people.isPending}
            usersError={people.error}
            retryUsers={() => {
              void people.refetch();
            }}
            openCalendar={() => {
              calendarOpener.current =
                document.activeElement instanceof HTMLElement
                  ? document.activeElement
                  : null;
              setEditorCalendar(true);
            }}
            close={() => finishEditor()}
            onSaved={taskSaved}
            restoreFocus={() => {
              if (document.activeElement?.closest('[role="dialog"]')) return;
              if (editorOpener.current?.isConnected)
                editorOpener.current.focus();
              else main.current?.focus();
            }}
          />
        </Suspense>
      )}
      {editor && editorCalendar && (
        <Dialog open onOpenChange={setEditorCalendar}>
          <DialogContent
            showCloseButton={false}
            className="calendar-dialog"
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              if (
                isCurrent(client, session) &&
                !document.querySelector('.editor-confirm[data-state="open"]')
              ) {
                calendarOpener.current?.focus();
              }
            }}
          >
            <div className="calendar-heading">
              <DialogTitle>Перейти к событию</DialogTitle>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="Закрыть календарь"
                onClick={() => setEditorCalendar(false)}
              >
                <X aria-hidden="true" />
              </Button>
            </div>
            <DialogDescription>
              Выберите событие, чтобы открыть его задачу.
            </DialogDescription>
            <Suspense fallback={calendarLoading}>
              <CalendarPanel
                session={session}
                scope={scope}
                selection={calendar}
                onSelection={selectCalendar}
                taskNames={taskNames}
                onEvent={(event) => {
                  setEditorCalendar(false);
                  revealEvent(event);
                }}
              />
            </Suspense>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
