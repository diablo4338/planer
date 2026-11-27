import { afterEach, expect, test, vi } from "vitest";
import { listEvents, logout, updateTask } from "./generated/client";
import { ApiError, request, SessionChangedError } from "./request";

afterEach(() => vi.unstubAllGlobals());

const id = "25ec45de-ce95-439f-90d3-fbfd1d68b1fa";
const session = { csrfToken: "fixture-token", isCurrent: () => true };

test("generated mutations send the initiating session CSRF and preserve explicit null", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ version: 2, description: null }));
  vi.stubGlobal("fetch", fetcher);

  await expect(
    updateTask(id, { expected_version: 1, description: null }, { session }),
  ).resolves.toMatchObject({ version: 2, description: null });
  expect(fetcher).toHaveBeenCalledTimes(1);
  const [url, init] = fetcher.mock.calls[0]!;
  expect(url).toBe(`/api/tasks/${id}`);
  expect(init?.credentials).toBe("same-origin");
  expect(new Headers(init?.headers).get("X-CSRF-Token")).toBe("fixture-token");
  expect(JSON.parse(String(init?.body))).toEqual({
    expected_version: 1,
    description: null,
  });
});

test("calendar dates stay strings and the read uses its initiating session binding", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json([{ event_date: "2026-10-25" }]));
  vi.stubGlobal("fetch", fetcher);
  await expect(
    listEvents({ from: "2026-10-25", to: "2026-10-26" }, { session }),
  ).resolves.toEqual([{ event_date: "2026-10-25" }]);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(String(fetcher.mock.calls[0]?.[0])).toContain("from=2026-10-25");
  expect(
    new Headers(fetcher.mock.calls[0]?.[1]?.headers).get("X-CSRF-Token"),
  ).toBe("fixture-token");
  expect(String(fetcher.mock.calls[0]?.[0])).not.toContain("fixture-token");
});

test("workspace reads fail closed while session discovery remains unbound", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ id }));
  vi.stubGlobal("fetch", fetcher);
  await expect(request("/api/tasks")).rejects.toBeInstanceOf(
    SessionChangedError,
  );
  await expect(request("/api/users/me")).resolves.toEqual({ id });
  expect(fetcher).toHaveBeenCalledOnce();
  expect(
    new Headers(fetcher.mock.calls[0]?.[1]?.headers).has("X-CSRF-Token"),
  ).toBe(false);
});

test("a mismatched read binding is never retried with newer credentials", async () => {
  const response = Response.json(
    { error: { code: "session_binding_mismatch" } },
    { status: 403 },
  );
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(response);
  vi.stubGlobal("fetch", fetcher);
  await expect(request("/api/tasks", { session })).rejects.toMatchObject({
    status: 403,
    body: { error: { code: "session_binding_mismatch" } },
  });
  expect(fetcher).toHaveBeenCalledOnce();
});

test("unbound or retired writes fail before network dispatch", async () => {
  const fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetcher);
  await expect(logout()).rejects.toBeInstanceOf(SessionChangedError);
  await expect(
    logout({ session: { ...session, isCurrent: () => false } }),
  ).rejects.toBeInstanceOf(SessionChangedError);
  await expect(
    request("https://other.example.test/api/tasks"),
  ).rejects.toBeInstanceOf(TypeError);
  expect(fetcher).not.toHaveBeenCalled();
});

test("logout accepts the empty 204 response", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetcher);
  await expect(logout({ session })).resolves.toBeUndefined();
});

test("a new cookie can cause CSRF rejection without fetching or replaying with a newer credential", async () => {
  const body = {
    error: { code: "csrf_rejected", message: "Could not verify." },
  };
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(async (url, init) => {
      if (url === "/api/users/me")
        return Response.json({ csrf_token: "newer-token" });
      if (new Headers(init?.headers).get("X-CSRF-Token") === "newer-token")
        return new Response(null, { status: 204 });
      return Response.json(body, { status: 403 });
    });
  vi.stubGlobal("fetch", fetcher);
  await expect(logout({ session })).rejects.toMatchObject({
    status: 403,
    body,
  });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(
    new Headers(fetcher.mock.calls[0]![1]?.headers).get("X-CSRF-Token"),
  ).toBe("fixture-token");
});

test("the client exposes typed errors from the current session", async () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json(
          { error: { code: "authentication_required" } },
          { status: 401 },
        ),
      ),
  );
  await expect(logout({ session })).rejects.toBeInstanceOf(ApiError);
});

test.each([200, 401, 403])(
  "ignores an in-flight response with status %s when its context retires",
  async (status) => {
    let current = true;
    let respond!: (response: Response) => void;
    const fetcher = vi.fn<typeof fetch>().mockReturnValue(
      new Promise((resolve) => {
        respond = resolve;
      }),
    );
    vi.stubGlobal("fetch", fetcher);
    const operation = updateTask(
      id,
      { expected_version: 1, description: null },
      { session: { ...session, isCurrent: () => current } },
    );
    current = false;
    respond(Response.json({ fixture: true }, { status }));
    await expect(operation).rejects.toBeInstanceOf(SessionChangedError);
    expect(fetcher).toHaveBeenCalledOnce();
  },
);

test("an asynchronous response body cannot publish after session replacement", async () => {
  let current = true;
  let decode!: (body: unknown) => void;
  const json = vi.fn(
    () =>
      new Promise((resolve) => {
        decode = resolve;
      }),
  );
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({ status: 200, ok: true, json }),
  );
  const result = listEvents(
    { from: "2026-10-25", to: "2026-10-26" },
    { session: { ...session, isCurrent: () => current } },
  );
  await vi.waitFor(() => expect(json).toHaveBeenCalled());
  current = false;
  decode([{ event_date: "2026-10-25" }]);
  await expect(result).rejects.toBeInstanceOf(SessionChangedError);
});
