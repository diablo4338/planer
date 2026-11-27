import { expect, type Page } from "@playwright/test";
import type { CurrentUser } from "../../src/api/generated/models";

export async function workspaceGet(page: Page, path: string) {
  const me = await page.request.get("/api/users/me");
  expect(me.status()).toBe(200);
  const { csrf_token } = (await me.json()) as CurrentUser;
  return page.request.get(path, { headers: { "X-CSRF-Token": csrf_token } });
}
