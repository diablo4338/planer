import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import type { CurrentUser, TreeTask } from "../../src/api/generated/models";
import { workspaceGet } from "./workspace-api";

const sessions = JSON.parse(process.env.STAGE3_SESSIONS ?? "{}") as Record<
  string,
  string
>;
const origin = process.env.PLAYWRIGHT_BASE_URL!;
test.skip(
  process.env.STAGE61_BROWSER !== "1",
  "Requires the isolated signed browser provider",
);

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, wait };
}

async function install(context: BrowserContext, key: string) {
  await context.addCookies([
    {
      name: "family_plan_session",
      value: sessions[key]!,
      url: origin,
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
}

function profile(page: Page) {
  return page.getByRole("button", { name: "Профиль и настройки" });
}

async function me(page: Page): Promise<CurrentUser> {
  const response = await page.request.get("/api/users/me");
  expect(response.status()).toBe(200);
  return (await response.json()) as CurrentUser;
}

async function signedLogin(page: Page, user: "maria" | "alex") {
  // Replace only the external authorization page. The callback, PKCE exchange,
  // signature/nonce verification, session issuance and Set-Cookie are real.
  const authorization = await page.request.get("/api/auth/google", {
    maxRedirects: 0,
  });
  expect(authorization.status()).toBe(303);
  const request = new URL(authorization.headers().location!);
  expect(request.origin).toBe("https://accounts.google.com");
  const callbackUrl = new URL("/api/auth/callback", origin);
  const code = Buffer.from(
    JSON.stringify({
      user,
      nonce: request.searchParams.get("nonce"),
      challenge: request.searchParams.get("code_challenge"),
    }),
  ).toString("base64url");
  callbackUrl.searchParams.set("state", request.searchParams.get("state")!);
  callbackUrl.searchParams.set("code", code);
  const callback = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/auth/callback",
  );
  await page.goto(callbackUrl.toString());
  const response = await callback;
  expect(response.status()).toBe(303);
  const cookie = await response.headerValue("set-cookie");
  expect(cookie).toMatch(/^family_plan_session=.*HttpOnly.*SameSite=lax/i);
  expect(cookie).not.toContain("family_plan_oauth=");
  await expect(profile(page)).toHaveText(user === "alex" ? "А" : "М");
  return me(page);
}

for (const user of ["alex", "maria"] as const) {
  test(`stale workspace reads are refused after login as ${user}`, async ({
    page,
    context,
  }) => {
    await install(
      context,
      user === "alex" ? "audit-rotation" : "audit-rotation-next",
    );
    await page.addInitScript(() => {
      Object.defineProperty(window, "BroadcastChannel", {
        configurable: true,
        value: undefined,
      });
      window.addEventListener(
        "visibilitychange",
        (event) => event.stopImmediatePropagation(),
        true,
      );
    });
    await page.goto("/");
    await expect(profile(page)).toHaveText("М");
    const old = await me(page);
    const tree = await workspaceGet(page, "/api/tasks?scope=all");
    const [row] = (await tree.json()) as TreeTask[];
    expect(row).toBeDefined();

    // Hold a real, authorized old response after its transaction completed.
    const oldReply = gate();
    const sendOld = gate();
    let oldHeld = false;
    await page.route("**/api/events?*", async (route) => {
      if (oldHeld) return route.continue();
      oldHeld = true;
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      oldReply.release();
      await sendOld.wait;
      await route.fulfill({ response });
    });
    // Trigger a new range without changing the authenticated generation.
    await page.getByRole("button", { name: "Следующий месяц" }).click();
    await oldReply.wait;
    const second = await context.newPage();
    const fresh = await signedLogin(second, user);
    expect(fresh.csrf_token === old.csrf_token).toBe(false);
    expect(fresh.id === old.id).toBe(user === "maria");
    await expect(profile(page)).toHaveText("М");

    // Exercise endpoints that have no standalone UI action (such as history)
    // from the stale page with its captured credential and shared new cookie.
    const results = await page.evaluate(
      async ({ csrf, id }) => {
        const path = "/api/tasks/" + id;
        const endpoints = [
          path,
          path + "/ancestors",
          path + "/history",
          "/api/users",
        ];
        return Promise.all(
          endpoints.map(async (endpoint) => {
            const response = await fetch(endpoint, {
              headers: { "X-CSRF-Token": csrf },
            });
            return {
              status: response.status,
              body: await response.json(),
              cache: response.headers.get("cache-control"),
            };
          }),
        );
      },
      { csrf: old.csrf_token, id: row!.id },
    );
    for (const result of results) {
      expect(result).toEqual({
        status: 403,
        cache: "no-store",
        body: {
          error: {
            code: "session_binding_mismatch",
            message: "Refresh your sign-in session.",
          },
        },
      });
    }

    // A real scope switch dispatches both workspace queries before either
    // mismatch is delivered to React. The browser must send the old binding.
    const gotBoth = gate();
    const releaseBoth = gate();
    const rejected = new Set<string>();
    await page.route(/\/api\/(tasks|events)\?.*scope=all/, async (route) => {
      if (rejected.size === 2) return route.continue();
      const path = new URL(route.request().url()).pathname;
      expect(route.request().headers()["x-csrf-token"] === old.csrf_token).toBe(
        true,
      );
      const response = await route.fetch();
      expect(response.status()).toBe(403);
      expect((await response.json()).error.code).toBe(
        "session_binding_mismatch",
      );
      rejected.add(path);
      if (rejected.size === 2) gotBoth.release();
      await releaseBoth.wait;
      await route.fulfill({ response });
    });
    const freshRead = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/tasks" &&
        response.status() === 200 &&
        response.request().headers()["x-csrf-token"] === fresh.csrf_token,
    );
    try {
      await page.getByRole("button", { name: "Все", exact: true }).click();
      await gotBoth.wait;
      expect([...rejected].sort()).toEqual(["/api/events", "/api/tasks"]);
      releaseBoth.release();
      await freshRead;
    } finally {
      releaseBoth.release();
      sendOld.release();
    }
    await expect(profile(page)).toHaveText(user === "alex" ? "А" : "М");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect((await workspaceGet(second, "/api/tasks?scope=all")).status()).toBe(
      200,
    );
  });

  test(`delayed logout leaves the newer ${user} cookie and server session usable`, async ({
    page,
    context,
  }) => {
    await install(context, user === "alex" ? "audit-late" : "audit-late-next");
    await page.goto("/");
    await expect(profile(page)).toHaveText("М");
    const old = await me(page);
    const committed = gate();
    const deliver = gate();
    await page.route("**/api/auth/logout", async (route) => {
      const response = await route.fetch();
      expect(response.status()).toBe(204);
      expect(response.headers()["set-cookie"]).toBeUndefined();
      committed.release();
      await deliver.wait;
      await route.fulfill({ response });
    });
    const oldResponse = page.waitForResponse("**/api/auth/logout");
    try {
      await profile(page).click();
      await page.getByRole("menuitem", { name: "Выйти", exact: true }).click();
      await committed.wait;
      expect((await page.request.get("/api/users/me")).status()).toBe(401);
      const second = await context.newPage();
      const fresh = await signedLogin(second, user);
      expect(fresh.id === old.id).toBe(user === "maria");
      expect(fresh.csrf_token === old.csrf_token).toBe(false);
      const newCookie = (await context.cookies()).find(
        ({ name }) => name === "family_plan_session",
      );
      expect(newCookie?.httpOnly).toBe(true);
      deliver.release();
      expect((await oldResponse).status()).toBe(204);
      expect(
        (await context.cookies()).find(
          ({ name }) => name === "family_plan_session",
        )?.value === newCookie?.value,
      ).toBe(true);
      expect((await me(second)).id).toBe(fresh.id);
      expect(
        (await workspaceGet(second, "/api/tasks?scope=all")).status(),
      ).toBe(200);
    } finally {
      deliver.release();
    }
  });
}
