export class ApiError<T = unknown> extends Error {
  constructor(
    public readonly status: number,
    public readonly body: T,
  ) {
    super(`API request failed (HTTP ${status})`);
    this.name = "ApiError";
  }
}

export class SessionChangedError extends Error {
  constructor() {
    super("The initiating session is no longer active.");
    this.name = "SessionChangedError";
  }
}

export type ErrorType<T> = ApiError<T> | SessionChangedError;

export type RequestOptions = RequestInit & {
  session?: {
    csrfToken: string;
    isCurrent: () => boolean;
  };
};

export async function request<T>(
  url: string,
  options: RequestOptions = {},
): Promise<T> {
  if (!url.startsWith("/api/"))
    throw new TypeError("Expected a relative API URL");
  const { session, ...init } = options;
  const method = (init.method ?? "GET").toUpperCase();
  const headers = new Headers(init.headers);
  const bootstrap =
    method === "GET" && (url === "/api/users/me" || url === "/api/health");
  if (!session && !bootstrap) throw new SessionChangedError();
  if (session) {
    headers.set("X-CSRF-Token", session.csrfToken);
  }

  function assertCurrent() {
    if (session && !session.isCurrent()) throw new SessionChangedError();
  }
  assertCurrent();
  const response = await fetch(url, {
    ...init,
    headers,
    credentials: "same-origin",
    redirect: "error",
  });
  assertCurrent();
  const body: unknown =
    response.status === 204
      ? undefined
      : response.ok
        ? await response.json()
        : await response.json().catch(() => null);
  assertCurrent();
  if (!response.ok) throw new ApiError(response.status, body);
  return body as T;
}
