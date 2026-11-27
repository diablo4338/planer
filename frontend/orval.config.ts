import { defineConfig } from "orval";

const output = process.env.API_OUTPUT ?? "src/api/generated";

export default defineConfig({
  familyPlan: {
    input: {
      target: "api/openapi.json",
      filters: { mode: "exclude", tags: ["oauth"] },
    },
    output: {
      target: `${output}/client.ts`,
      schemas: { path: `${output}/models.ts`, mode: "single" },
      client: "react-query",
      httpClient: "fetch",
      override: {
        mutator: { path: "src/api/request.ts", name: "request" },
        fetch: { includeHttpResponseReturnType: false },
        query: { signal: true },
      },
    },
  },
});
