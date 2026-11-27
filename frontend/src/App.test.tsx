import { QueryClientProvider } from "@tanstack/react-query";
import { createAppClient } from "./query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { App } from "./App";

test("renders the scaffold heading", () => {
  expect(
    renderToStaticMarkup(
      <QueryClientProvider client={createAppClient()}>
        <App />
      </QueryClientProvider>,
    ),
  ).toContain("Family Plan</h1>");
});
