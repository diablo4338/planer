import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import type { CurrentUser, ErrorResponse } from "./api/generated/models";
import {
  ApiError,
  SessionChangedError,
  type RequestOptions,
} from "./api/request";

export type Session = { generation: string; user: CurrentUser };
export const sessionKey = ["session"] as const;
export const noticeKey = ["session-notice"] as const;
export const workspaceKey = ["workspace"] as const;
export const sessionWorkspaceKey = (session: Session) =>
  [...workspaceKey, session.generation] as const;
export const taskListKey = (session: Session) =>
  [...sessionWorkspaceKey(session), "tasks"] as const;

export function isCurrent(client: QueryClient, session: Session) {
  return (
    client.getQueryData<Session | null>(sessionKey)?.generation ===
    session.generation
  );
}

export function sessionRequest(
  client: QueryClient,
  session: Session,
  signal?: AbortSignal,
): RequestOptions {
  return {
    signal,
    session: {
      csrfToken: session.user.csrf_token,
      isCurrent: () => isCurrent(client, session),
    },
  };
}

export function isStatus(error: unknown, status: number) {
  return error instanceof ApiError && error.status === status;
}

export function needsSessionRefresh(error: unknown) {
  const code =
    error instanceof ApiError
      ? (error.body as ErrorResponse | null)?.error?.code
      : undefined;
  return (
    isStatus(error, 401) ||
    (isStatus(error, 403) &&
      (code === "csrf_rejected" || code === "session_binding_mismatch"))
  );
}

export function clearWorkspace(client: QueryClient) {
  if (
    typeof history !== "undefined" &&
    (history.state?.familyPlanTask || history.state?.familyPlanEditor)
  ) {
    history.replaceState(null, "");
  }
  toast.dismiss();
  void client.cancelQueries({ queryKey: workspaceKey });
  client.removeQueries({ queryKey: workspaceKey });
  client.getMutationCache().clear();
}

export function endSession(client: QueryClient) {
  void client.cancelQueries({ queryKey: sessionKey });
  client.setQueryData(noticeKey, false);
  client.setQueryData(sessionKey, null);
  clearWorkspace(client);
}

export function recheckSession(client: QueryClient) {
  // Reset cancels any older validation and removes its data before refetching.
  void client.resetQueries({ queryKey: sessionKey });
  clearWorkspace(client);
  client.setQueryData(noticeKey, true);
}

export function createAppClient() {
  const onFailure = (error: unknown, key?: readonly unknown[]) => {
    if (key?.[0] !== "workspace" || !needsSessionRefresh(error)) return;
    const current = client.getQueryData<Session | null>(sessionKey);
    if (current?.generation === key[1]) {
      // A rejected request may have used a cookie that has since changed.
      // Confirm the browser's current session before clearing it.
      recheckSession(client);
    }
  };
  const client: QueryClient = new QueryClient({
    queryCache: new QueryCache({
      onError: (error, query) => onFailure(error, query.queryKey),
    }),
    mutationCache: new MutationCache({
      onError: (error, _variables, _context, mutation) =>
        onFailure(error, mutation.options.mutationKey),
    }),
    defaultOptions: {
      queries: {
        staleTime: 20_000,
        retry: (count, error) =>
          count < 1 &&
          !(error instanceof SessionChangedError) &&
          (!(error instanceof ApiError) || error.status >= 500),
      },
      mutations: { retry: false },
    },
  });
  return client;
}

export function errorMessage(error: unknown) {
  if (isStatus(error, 401) || needsSessionRefresh(error))
    return "Сеанс изменился. Проверьте вход и повторите действие.";
  if (isStatus(error, 403)) return "Недостаточно прав для этого действия.";
  if (isStatus(error, 404)) return "Задача больше недоступна.";
  if (isStatus(error, 409))
    return "Задача изменилась. Проверьте обновлённый статус и повторите действие.";
  if (isStatus(error, 422))
    return "Изменение отклонено сервером. Обновите данные и попробуйте снова.";
  if (error instanceof ApiError)
    return "Не удалось получить ответ сервера. Попробуйте ещё раз.";
  return "Не удалось подключиться. Проверьте соединение и попробуйте ещё раз.";
}
