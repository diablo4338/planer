# Stage 6.4 verification register

## Cleanup inventory

| Class | Publication and local handling |
|---|---|
| Production and development source | Publish backend app, Alembic migrations, frontend source and public assets. Keep mockups as the development visual reference. |
| Required configuration and lockfiles | Publish Compose, two environment examples, Dockerfiles and context exclusions, development and production Caddy configs, tool configs, uv and npm locks. |
| Required generated source | Publish OpenAPI snapshot, Orval config and generated TypeScript client and models. |
| Tests and fixtures | Publish backend tests and PostgreSQL fixtures, frontend unit and browser tests and isolated browser provider configuration. |
| Reusable audit tools | Publish `tools/verification` proxy and browser runners, fixtures and override, and `tools/audit` frontend mutation runner and PostgreSQL measurement scripts. Backend mutation runners stay under `backend/tests`. |
| Essential documentation | Publish README, AGENTS and docs. |
| Historical verification and obsolete documents | Local archive `.artifacts-local/through-stage-6.2/` contains the original stage tree, reports, screenshots, transcripts, ZIP, coverage and audit evidence, original root documentation, obsolete production template and standalone FastAPI sample. |
| Temporary and local files | `.verification/` holds current scratch reports and clean copies. Caches, local skills, IDE user files, virtual environments, dependencies and build products stay local. |
| Sensitive files | Local environment and authentication state are excluded from publication and image inputs. |

No Git commits or tracked paths existed when Stage 6.4 started. The archive and test evidence are local only.

## Executed verification

| Area | Result |
|---|---|
| Original baseline | 362 PostgreSQL tests and 92 Vitest tests passed. The four-module gate held at 298/298 statements and 78/78 branches. |
| Patched development stack | 362 PostgreSQL tests passed on Python 3.13.18 and PostgreSQL 17.12, including the concurrency and security suites. Ruff lint and format, mypy, Alembic upgrade/downgrade/upgrade and schema drift checks passed. Domain and assignment coverage stayed at 100%. |
| Frontend | 92 Vitest tests passed. ESLint, Prettier, TypeScript, Vite production build and OpenAPI regeneration/drift check passed. |
| Browser | 37 Playwright scenarios passed on both development image sets. The output-path follow-up reran workspace, scaffold, isolation and editor scenarios. Desktop and mobile workspace captures were compared to SVG mockups at 1440x900 and 390x844. The production SPA sign-in screen loaded at both viewports without page errors or CSP violations. |
| Mutation | 44 killed, with 14 domain, 3 assignment, 10 backend security, 8 backend session and 9 frontend session. No survivors or invalid mutants. |
| Relocated tools | Proxy/auth smoke, migration smoke, browser suite, frontend mutants, disposable performance SQL and admission lock measurement executed from their permanent paths. |
| Production clean copy | Built from Git publication candidates using the included lockfiles and synthetic environment. Fresh PostgreSQL initialization and startup migrations succeeded. SPA fallback, hashed assets, no-store API, unauthenticated 401, hidden OpenAPI, secure OAuth binding cookie, oversized headers and declared/chunked bodies, maximum-size authenticated creation and edit, and calendar requests passed. |
| Production hardening | Backend and Caddy ran non-root with read-only root filesystems and no capabilities. PostgreSQL and backend ports were unpublished. Caddy's project storage remained writable. Three healthy services and bounded container logs were verified. Synthetic OAuth callback code, session token, client secret and task title were absent from the checked service logs. |
| Ingress and persistence | Local smoke checks used the application Caddy HTTP listener. Restart and forced recreation preserved the seeded session, task, and admission state. The central HTTPS listener, public certificate, VPN reachability and remote Portainer Git deployment require target acceptance. |
| Operator and migration contention | With a shared admission transaction held, revoke and cleanup returned exit 1 under a one-second budget and retried successfully after release. Two migration processes simultaneously waited on the migration advisory lock and completed after release. Startup rejected missing OAuth credentials and a nonexistent database with sanitized diagnostics. |

Commands were run from the documented development and production entry points. Main verification commands included `docker compose config --quiet`, `docker compose build --no-cache`, `docker compose up --build --wait`, `docker compose restart`, `docker compose up --force-recreate --wait`, `docker compose ps`, `docker compose logs`, and `caddy validate`. The regression commands, lockfile checks and mutation invocations are in the [runbook](../README.md). Production probes are in [production-http.py](../tools/verification/production-http.py), [production-operator.py](../tools/verification/production-operator.py) and [production-browser.mjs](../tools/verification/production-browser.mjs). They use disposable infrastructure and synthetic identities.

The first production preflight exposed the original Caddy binary file capability, which conflicted with dropping all capabilities. Another check exposed the need for explicit unmatched-host handling and a 512 KiB body cap for a worst-case escaped JSON payload. The initial CSP blocked inline UI styles in a real browser. The final policy allows inline styles while leaving same-origin script restrictions in place. Initial lint/format failures were corrected before the full passing run. The seven-case frontend mutation invocation was repeated with the two session hardening cases enabled.

## Supply chain and publication

Gitleaks 8.30.1 found no leaks in the publication candidates. The local ignored environment was outside the scan and build contexts. A canonical Git history was unavailable. The largest publication file is the npm lockfile. An npm production advisory audit found zero advisories. At the Stage 6.4 baseline, Trivy 0.76.2 scanned saved Linux/amd64 production images with an advisory database updated at 2026-11-27 07:06 UTC. Package rows below can report the same advisory against several packages.

| Production image | Docker image ID | Findings |
|---|---|---|
| Backend, Python 3.13.18 slim Bookworm | `sha256:c38a4e1e9f93d25551afdca9fcc8cc6d3c405b33816bdfdbc3de0f53c0eb828d` | Debian 284 rows, including 2 critical and 44 high. Zero Python package findings. |
| Edge, Caddy 2.11.9 with Go 1.27.4 on Alpine 3.24.3 | `sha256:2baf41f99be7b1c55d1cbeb8687eadb6c47f98523f67c07d190cbd1a778d221d` | Alpine 11 rows at medium/low. Go 9 rows including 2 high. |
| PostgreSQL 17.12 Bookworm | `sha256:1eff563f6c868b9b433566e9f3cf6e5c79fbd3b95bf70ec7277d376cdbfc50d7` | Debian 560 rows, including 3 critical and 116 high. Bundled `gosu` 61 Go rows including 1 critical and 25 high. |

Python and PostgreSQL received same-series patch updates, and unused runtime pip was removed. The stock Caddy modules are built against patched Go to address the HTTP/1 request-body limiter advisory CVE-2026-97054. Caddy 2.11.9 also includes the go-jose v4 correction. The remaining high Caddy rows involve go-jose v3 JWK handling and parsing untrusted HTML. This stack uses no Caddy JWK authentication or untrusted HTML parsing route. Remaining Debian critical rows concern SQLite, zlib ZIP creation and PostgreSQL image XML handling. Those inputs are not exposed by application routes. The `gosu` Go rows concern a bundled startup privilege-drop helper outside the request path. The OS and binary findings remain in evidence and should be reassessed when base images refresh or input surfaces change. Use the same scan for the target architecture and the exact deployed images.

The repository is prepared for publication review. External release still requires the selected Docker/Portainer topology, actual HTTPS origin and callback registration, a real Google admission check, and an operator decision on per-client edge throttling. TD-004 remains open. No backup, recovery or monitoring services are in scope.

Detailed Stage 6.4 logs, scan reports and browser captures are in the ignored local directory `.artifacts-local/stage-6.4-verification/`. Temporary image exports, scanner cache, clean-copy directories and disposable test volumes were removed. The original development stack remains available.

## Standalone Compose verification

Both Compose entry points were validated and started separately on disposable local PostgreSQL volumes. The production port mapping was interpolated using a documentation-only VPN address and exercised on loopback. Production served HTTP through a single published Caddy port and retained only the PostgreSQL volume. Caddy validation, automatic Alembic migration to head, operator lock timeout and retry, and forced recreation with the same data volume passed.

The production HTTP smoke used the configured public Host and verified the HTTPS OAuth callback URI, Secure binding cookie, wrong-Host rejection, authentication and Origin guards, cache and security headers, oversized headers and bodies, and legitimate maximum-size task saves. The Playwright smoke rendered the compiled sign-in page at 1440x900 and 390x844 without CSP errors. The development stack passed health and 87 PostgreSQL-backed authentication, session binding and revocation regression tests. Local evidence is under `.artifacts-local/standalone-compose-verification/`. The actual Portainer Git deployment, VPN peer access, central TLS and real Google flow require target verification.
