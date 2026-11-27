import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(new URL("../../frontend/package.json", import.meta.url));
const { chromium } = require("@playwright/test");
const port = Number(process.argv[2]);
assert(port > 0 && port <= 65535, "Pass the isolated Caddy loopback port");
const reports = resolve(".verification/browser");
await mkdir(reports, { recursive: true });

const browser = await chromium.launch({
  channel: process.env.PLAYWRIGHT_CHANNEL ?? "msedge",
  args: [
    "--no-proxy-server",
    "--host-resolver-rules=MAP planer.smart-watering.org 127.0.0.1",
  ],
});
try {
  for (const [width, height, mockup] of [
    [1440, 900, "desktop"],
    [390, 844, "mobile-calendar"],
  ]) {
    const page = await browser.newPage({ viewport: { width, height } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (/Content Security Policy|violates/i.test(message.text())) {
        errors.push(message.text());
      }
    });
    const response = await page.goto(`http://planer.smart-watering.org:${port}/`);
    assert.equal(response.status(), 200);
    await page.getByRole("link", { name: /Google/ }).waitFor();
    assert.deepEqual(errors, []);
    await page.screenshot({ path: resolve(reports, `production-${width}.png`) });
    await page.goto(pathToFileURL(resolve("mockups", `${mockup}.svg`)).href);
    await page.screenshot({ path: resolve(reports, `mockup-${width}.png`) });
    await page.close();
  }
  console.log("Production SPA rendered at both launch viewports with no CSP errors.");
} finally {
  await browser.close();
}
