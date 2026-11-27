import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import SwaggerParser from "@apidevtools/swagger-parser";

const mode = process.argv[2];
const storedSchema = "api/openapi.json";
const generated = "src/api/generated";
const files = ["client.ts", "models.ts"];
const url =
  process.env.API_SCHEMA_URL ?? "http://127.0.0.1:8080/api/openapi.json";

function generate(output) {
  execFileSync(
    process.execPath,
    ["node_modules/orval/dist/bin/orval.mjs", "--config", "orval.config.ts"],
    {
      env: { ...process.env, API_OUTPUT: output },
      stdio: "inherit",
    },
  );
  execFileSync(
    process.execPath,
    [
      "node_modules/prettier/bin/prettier.cjs",
      "--write",
      ...files.map((file) => join(output, file)),
    ],
    {
      stdio: "inherit",
    },
  );
}

assert.ok(mode === "sync" || mode === "check", "Choose sync or check.");
const response = await globalThis.fetch(url, {
  signal: globalThis.AbortSignal.timeout(10_000),
});
assert.ok(response.ok, `OpenAPI export returned HTTP ${response.status}`);
const schema = await response.json();
await SwaggerParser.validate(globalThis.structuredClone(schema), {
  resolve: { external: false },
});

if (mode === "sync") {
  await mkdir("api", { recursive: true });
  await writeFile(storedSchema, JSON.stringify(schema, null, 2) + "\n", "utf8");
  generate(generated);
} else {
  assert.deepEqual(
    JSON.parse(await readFile(storedSchema, "utf8")),
    schema,
    "OpenAPI drift. Run npm run api:sync.",
  );
  const temporary = await mkdtemp("src/api/.api-check-");
  try {
    generate(temporary);
    for (const name of files) {
      const read = async (directory) =>
        (await readFile(join(directory, name), "utf8")).replaceAll(
          "\r\n",
          "\n",
        );
      assert.equal(
        await read(generated),
        await read(temporary),
        `Generated ${name} drift. Run npm run api:sync.`,
      );
    }
  } finally {
    assert.equal(dirname(resolve(temporary)), resolve("src/api"));
    await rm(temporary, { recursive: true, force: true });
  }
  process.stdout.write(
    "OpenAPI is valid and generated output is reproducible.\n",
  );
}
