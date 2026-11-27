# Development instructions

Read [the specification](docs/SPECIFICATION.md), [architecture and technical debt](docs/ARCHITECTURE.md), and the [runbook](README.md) before changing code. Confirmed requirements override MVP assumptions. Preserve approved SVG mockups and report consequential decisions.

Work one approved stage at a time. State planned changes, then report changed files, commands, results and risks. Preserve existing work and obtain approval before proceeding to the next stage, committing, pushing, destructive operations or external deployment. Never expose secrets or use live accounts for tests.

The backend owns permissions, transitions and invariants. Preserve the complete PostgreSQL lock order. Protected workspace work binds to the initiating session. Logout invalidates that session and sends no Set-Cookie. Keep browser credentials in memory only, use relative API URLs, and retain the shared form and centralized dirty guard.

Test domain and concurrency changes on actual PostgreSQL in disposable databases. Keep the domain coverage and mutation gates. Generate and check the OpenAPI client using the documented commands. Keep dependencies pinned and preserve lockfiles. Preserve stable technical debt identifiers and document closure evidence.

Use relevant installed skills for PostgreSQL, security, UI/UX, shadcn, React, accessibility and Playwright. Verify UI changes in a real browser at 390x844 and 1440x900 against the mockups, including keyboard, loading, errors, permissions and dirty navigation. Report missing capabilities. Keep the approved stack and avoid new services, task deletion or unrelated changes. Do not install unreviewed tooling.
