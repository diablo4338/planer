import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, realpathSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const reports = process.argv[2] ? resolve(process.argv[2]) : resolve(here, "../../.verification");
mkdirSync(reports, { recursive: true });
const frontend = resolve(here, "../../frontend");
const scratch = mkdtempSync(join(frontend, ".stage31-mutation-"));
const adapter = "src/api/request.ts";
const componentTests = "src/workspace.test.tsx";
const adapterTests = "src/api/request.test.ts";
const targets = [
  {
    name: "drop-initiating-context-check",
    file: adapter,
    test: adapterTests,
    change: (src) => src.replace("  assertCurrent();\n  const response", "  const response"),
    expected: "unbound or retired writes",
  },
  {
    name: "refresh-csrf-from-newer-session",
    file: adapter,
    test: adapterTests,
    change: (src) => src.replace(
      '    headers.set("X-CSRF-Token", session.csrfToken);',
      '    const me = await fetch("/api/users/me");\n    headers.set("X-CSRF-Token", (await me.json()).csrf_token);',
    ),
    expected: "without fetching or replaying",
  },
  {
    name: "accept-late-response-body",
    file: adapter,
    test: adapterTests,
    change: (src) => src.replace("  assertCurrent();\n  if (!response.ok)", "  if (!response.ok)"),
    expected: "asynchronous response body",
  },
  {
    name: "allow-old-401-to-recheck-new-session",
    file: "src/query.ts",
    test: componentTests,
    change: (src) => src.replace("if (current?.generation === key[1])", "if (current)"),
    expected: "late HTTP 401",
  },
  {
    name: "share-preferences-across-users",
    file: "src/workspace-store.ts",
    test: componentTests,
    change: (src) => src.replace('`family-plan-workspace:${userId}`', '"family-plan-workspace"'),
    expected: "another account receives its own preferences",
  },
  {
    name: "reuse-generation-for-same-user-rotation",
    file: "src/use-session.ts",
    test: componentTests,
    change: (src) => src.replace(/ &&\s+previous\.user\.csrf_token === user\.csrf_token/, ""),
    expected: "rotation resets them",
  },
  {
    name: "accept-old-status-success-callback",
    file: "src/task-details.tsx",
    test: componentTests,
    change: (src) => src.replaceAll("      if (!isCurrent(client, session)) return;\n", "")
      .replace('      if (isCurrent(client, session)) toast.success', '      toast.success'),
    expected: "late status success after same",
  },
];

if (process.argv.includes("--session-hardening")) {
  targets.push(
    {
      name: "omit-protected-read-binding",
      file: adapter,
      test: adapterTests,
      change: (src) => src.replace("  if (session) {", '  if (session && method !== "GET") {'),
      expected: "read uses its initiating session binding",
    },
    {
      name: "ignore-current-read-binding-mismatch",
      file: "src/query.ts",
      test: componentTests,
      change: (src) => src.replace(' || code === "session_binding_mismatch"', ""),
      expected: "workspace binding mismatch retires",
    },
  );
}

function run(test) {
  const output = join(scratch, "vitest-result.json");
  const result = spawnSync(
    process.execPath,
    [join(frontend, "node_modules/vitest/vitest.mjs"), "run", test, "--reporter=json", "--outputFile", output],
    { cwd: scratch, encoding: "utf8", timeout: 35_000 },
  );
  let report;
  try { report = JSON.parse(readFileSync(output, "utf8")); } catch { /* surfaced as invalid below */ }
  const assertions = report?.testResults.flatMap((file) => file.assertionResults) ?? [];
  if (result.error || !assertions.length) {
    throw new Error(`Could not run tests for ${test} (${result.status ?? "timeout"})\n${result.stderr}`);
  }
  return {
    status: result.status,
    failures: assertions.filter((item) => item.status === "failed").map((item) => item.fullName),
  };
}

try {
  for (const entry of ["src", "vitest.config.ts", "tsconfig.json", "package.json"]) {
    cpSync(join(frontend, entry), join(scratch, entry), { recursive: true });
  }
  for (const test of [adapterTests, componentTests]) {
    if (run(test).status !== 0) throw new Error(`Baseline failed in isolated directory for ${test}`);
  }
  const results = [];
  for (const target of targets) {
    const file = join(scratch, target.file);
    const original = readFileSync(file, "utf8").replaceAll("\r\n", "\n");
    const changed = target.change(original);
    if (changed === original) throw new Error(`Mutation did not apply: ${target.name}`);
    try {
      writeFileSync(file, changed);
      const { status, failures } = run(target.test);
      const verdict = status === 0 ? "survived" : failures.some((name) => name.includes(target.expected)) ? "killed" : "invalid";
      results.push({ name: target.name, verdict, expected: target.expected, failures });
      console.log(`${target.name}: ${verdict}`);
    } finally {
      writeFileSync(file, original);
    }
  }
  writeFileSync(join(reports, "frontend-mutations.json"), JSON.stringify(results, null, 2) + "\n");
  if (results.some((result) => result.verdict !== "killed")) process.exitCode = 1;
} finally {
  const checkedPath = realpathSync(scratch);
  if (!checkedPath.startsWith(join(realpathSync(frontend), ".stage31-mutation-"))) {
    throw new Error("Refusing to remove a directory outside the mutation workspace");
  }
  rmSync(checkedPath, { recursive: true, force: true });
}
