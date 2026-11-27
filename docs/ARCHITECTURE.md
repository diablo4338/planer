# Architecture

## Stack
Python FastAPI, SQLAlchemy 2, PostgreSQL, Alembic, Authlib OIDC, pytest; React + TypeScript + Vite, Tailwind CSS, shadcn/ui, Lucide, TanStack Query, React Hook Form, Zod, React DayPicker, Zustand only for shared UI state, Orval-generated OpenAPI client, Vitest and Playwright. Docker Compose and Caddy. Use compatible pinned versions and lockfiles; do not introduce Redis/Celery/Kubernetes without approval.

## Deployment
The public HTTPS origin is `https://planer.smart-watering.org`. Central Caddy on the VPN gateway terminates TLS and forwards HTTP over the VPN with the public Host preserved. The standalone production Compose file publishes only application Caddy's HTTP port on the operator-supplied VPN address and port. Application Caddy serves compiled React assets and proxies `/api/*` unchanged to FastAPI. PostgreSQL and FastAPI are unpublished. Browser requests use relative API URLs, and the backend enforces the fixed HTTPS origin and Secure cookie contract independently of the upstream HTTP hop. PostgreSQL is the sole persistent application volume. Startup runs migrations before serving HTTP, and services expose health checks and bounded container logs. Standalone development Compose uses Vite and a loopback Caddy listener. See the [operator runbook](../README.md) for setup and target verification.

## Data model
UUID primary keys for users/tasks/history. `users`: id, google_sub unique, email, name, optional avatar_url, created_at. `allowed_accounts`: normalized email unique, enabled, optional bound_google_sub unique; operator-managed. `tasks`: id, parent_id nullable self FK, author_id FK, assignee_id nullable FK, title, description, created_at/updated_at timestamptz UTC, status constrained enum, event_date DATE nullable, event_time TIME WITHOUT TIME ZONE nullable, event_description nullable, version integer >=1. Date/time modeled separately to preserve all-day semantics. FK deletes restricted, index parent_id, author_id, assignee_id, event_date. `task_status_history`: id, task_id, actor_id, old_status, new_status, created_at. `sessions`: hashed random opaque token, user_id, expiry, created_at; optional last_seen. OAuth transient state stored server-side with short expiry and one-time consumption. All timestamps generated server-side.

## Integrity and transactions
Use explicit service-layer authorization, Pydantic request/response schemas, forbid unknown input fields. Separate status endpoint, prohibit status/author edits through PATCH. Every mutation checks expected version, locks relevant task or uses atomic version predicate, increments version, updates timestamp; return 409 on stale version. Parent change and cycle validation serialized for all hierarchy mutations (e.g. transaction-scoped PostgreSQL advisory lock shared by create/reparent); recursive CTE detects descendants; use actual PostgreSQL tests, not SQLite substitutes. Status history inserted in same transaction as status change. No-op status transition rejected with 422. PATCH distinguishes omitted from explicit null. No DELETE endpoint. Permissions derived from persisted state, not client claims. For create, use client-generated task UUID or idempotency key (choose one consistently; prefer client-generated UUID retained across retries and conflict on mismatched payload); author set by server.

Task routes use the admission-aware application service. The HTTP authorization and domain operation share one READ COMMITTED transaction. The function-scoped auth dependency commits before any success response is sent and releases all locks on commit or rollback. It stages no ORM writes before the domain service. Create replay is resolved before prospective-assignee validation. Unchanged assignments and clears take no prospective-assignee row lock. A new assignment to an ineligible user returns HTTP 422 with code `assignee_ineligible`.

### Global lock order

1. Acquire the transaction-scoped admission advisory lock. Protected reads, bootstrap, task writes and logout take it shared. Allowlist add/revoke, login issuance/rotation and cleanup take it exclusive.
2. Protected requests lock the exact hashed session row `FOR SHARE`. Logout acquires `FOR UPDATE` from the start and deletes that row in the same transaction. Protected requests check enabled admission and expiry against a fresh snapshot after acquiring the locks.
3. A task write acquires the existing hierarchy advisory lock where applicable, then the target task row where applicable, then the prospective-assignee admission row `FOR SHARE` when required. Actor admission is synchronized in step 1. There is no actor/assignee row-lock upgrade. The domain layer retains its existing task lock order.
4. Exclusive operator and login flows acquire an admission row for mutation before touching that account's sessions or deleting the incoming cookie's session. Cleanup acquires the exclusive lock before deleting expired sessions and then expired OAuth states. These flows acquire neither hierarchy nor task locks. OAuth state creation and consumption use separate transactions. Google exchange and JWKS retrieval run before login acquires the admission lock.

The shared admission lock lets unrelated task and read transactions proceed concurrently. Rare exclusive operations wait for shared transactions to complete and can briefly delay new requests. The application CLI participates in the protocol. Any operator SQL that changes admission or sessions must follow the same lock order.

If revocation, rotation, logout, or cleanup wins synchronization and removes the initiating session, a later authorization of that cookie returns 401 before domain access. An operation that acquires authorization first may finish, and the corresponding invalidation waits for commit or rollback. Expiry is evaluated with the PostgreSQL clock after lock acquisition. A transaction authorized before expiry can complete afterward. Reads materialize protected data under the same authorization locks, then release them before HTTP delivery. Bytes already prepared or delivered cannot be recalled.

## Google login / security
Authorization Code and OIDC use Authlib, single-use state, nonce and PKCE S256. Register the exact HTTPS callback at `/api/auth/callback`. The provider validates the ID token's signature and claims and checks verified email. The backend binds an enabled allowlist entry to the stable Google subject, rejects identity conflicts and issues a fresh opaque session. The database stores the session hash. The production cookie `__Host-session` is Secure, HttpOnly, SameSite=Lax and scoped to Path=/ without Domain. Google tokens are transient. OAuth endpoints are rate-limited and have safe errors. The successful callback leaves the consumed attempt's binding cookie to expire so its response cannot erase a later attempt.

`GET /api/users/me` is the only cookie-authenticated bootstrap endpoint exempt from a prior binding. Protected workspace reads and mutations send `X-CSRF-Token` from the initiating session generation. Invalid or missing cookie credentials return 401 `authentication_required`. Valid-cookie workspace reads with missing or mismatched binding return 403 `session_binding_mismatch`. Mutations, including logout, also require the exact Origin and use 403 `csrf_rejected`. OAuth uses state, and health remains public. API responses use `Cache-Control: no-store`. The SPA holds the credential only in memory, and no credential travels in a URL.

The Orval adapter rejects retired work before dispatch and after HTTP reception and body decoding. On a current-generation mismatch the SPA rechecks bootstrap, switches generations when needed, and clears the retired caches and workspace. It never replays an in-flight read or write under a newly discovered session. Cross-tab lifecycle messages request revalidation, so an old logout notification cannot clear an already confirmed newer workspace. Aborting client-side waiting does not undo committed writes.

Logout deletes only the initiating server session and returns 204 without any `Set-Cookie`. Subsequent use of the obsolete cookie returns 401, including a repeated logout. Successful login overwrites the obsolete cookie, or it expires at its original Max-Age. Separate simultaneous successful login responses still have browser cookie delivery ordering. See the [technical debt and evidence](#technical-debt-and-audit-history).

## API contract
All paths relative to `/api`. JSON, UTC ISO timestamps, UUID strings, `event_date` YYYY-MM-DD, `event_time` HH:mm[:ss] or null. OpenAPI authoritative; regenerate client when contract changes.

| Method | Path | Purpose |
|---|---|---|
| GET | /auth/google | Begin OIDC via browser navigation |
| GET | /auth/callback | Validate OIDC, establish session, redirect |
| POST | /auth/logout | Revoke session |
| GET | /users/me | Identity and CSRF token (no-store) |
| GET | /users | Allowed active users, minimal id/name |
| GET | /tasks?scope=my\|all | Flat list of matching tasks plus ancestors, with parent ID, scope match and assignee display name |
| GET | /tasks/{id} | Full details and permissions |
| POST | /tasks | Create with client UUID and editable fields |
| PATCH | /tasks/{id} | Partial edits, expected_version |
| POST | /tasks/{id}/transition | target_status, expected_version |
| GET | /tasks/{id}/ancestors | Ordered root-to-parent IDs |
| GET | /tasks/{id}/history | Status audit |
| GET | /events?scope=my\|all&from=YYYY-MM-DD&to=YYYY-MM-DD | Events with ownership IDs and assignee display name, inclusive start/exclusive end, bounded range |
| GET | /health | Minimal health response without sensitive info |

Responses include permissions `editable_fields`, `can_assign`, `allowed_transitions` (empty if not permitted). Tree includes enough fields for title/status/assignee and expansion. Parent picker uses All tree independently of active scope. Standard errors: 401 no session, 403 denied, 404 missing, 409 conflict, 422 invalid payload/domain rule, 429 rate limit. Stable error code and safe message. API response/cache keys scope-aware; invalidate tasks, details, ancestors, history and affected calendar ranges after mutations. Avoid caching auth responses; no service worker caching of API in MVP.

## Frontend design

Approved [SVG mockups](../mockups/) anchor visual reviews. Russian UI copy, semantic status text, visible focus, keyboard navigation, accessible targets and mobile-first layouts are part of the design.

### Workspace

The workspace uses system UI typography, muted slate surfaces and a restrained blue accent. Tailwind theme tokens in [frontend theme tokens](../frontend/src/index.css) define surfaces, borders, status colors, focus, typography and spacing. The dark palette derives from the SVGs and the light palette uses the same contrast hierarchy. Theme preference follows light, dark or the system scheme. An external initialization script applies it before React mounts.

At 1024px and wider, the header centers the scope switch, the flexible tree sits beside the calendar sidebar, and read-only details open in a 540px right drawer. Below that breakpoint the tree fills the viewport, Tasks and Calendar use inset bottom tabs, and details fill the screen. Row indentation caps visually at four levels. Controls expose the actual level and details show the full ancestor path. The mobile tree keeps status text alongside the dot and shows assignee names in details.

The tree consumes the API's flat ordered response and context markers. TanStack Query stores tasks, assignee names and details in user-scoped caches. Zustand stores scope, expansion, selection and the mobile tab. Only scope and expanded UUIDs are persisted per user. Status changes use the server's allowed actions and current version. A conflict refreshes the details and tree before the user retries. Escape, close and browser Back dismiss details. Focus returns to the originating row or to the workspace.

### Shared form

The shared create and edit drawer follows the 540px edit mockup on desktop and fills the viewport on mobile. The header gives the form mode, parent context and dirty status. Save and Cancel stay in a separate footer while the fields scroll. An assignment-only drawer shows the protected title and description for context with their input controls read-only.

The parent picker expands inline to preserve hierarchy context and avoid popup clipping. Search results show the root-to-task path. The visible depth is capped while selection uses the actual UUID and hierarchy depth. The assignee picker uses the same shadcn dropdown primitives as the application shell. The date selector expands an inline Russian, Monday-first DayPicker with an ISO text entry. A separate removal control clears the event and its dependent fields. Manual replacement of a date preserves the other event values.

The modal uses a single pending navigation intent for ordinary exit and an explicit confirmation when replacing a conflicted draft or abandoning an uncertain creation. A version conflict shows server values while keeping the user's input. A creation whose response was lost offers an exact retry with frozen inputs. New task reveal follows server filtering and offers an explicit switch to All when appropriate.


### Calendar

The monthly calendar occupies the existing desktop sidebar with independent vertical scrolling. The mobile tab uses the full content width. Both show a Russian, Monday-first grid and selected-day list with event counts, time or all-day text, and textual status. A persistent selected style and a temporary static outline identify the revealed tree row. Closing details returns focus to that row when available. Event rows use the known parent title for context where available and details retain the authoritative full path.

The month and day are shared with the editor's calendar chooser and kept for the current workspace session. Dates and wall times are displayed without timezone conversion. The workspace timezone determines Today. Moving by month keeps the day number where possible and clamps to the last day of a shorter month. Clicking a date from an adjacent month opens that month. The chooser makes event navigation available while the editor drawer covers the desktop sidebar or fills the mobile screen. Browsing it leaves the draft intact and selecting an event invokes the existing guard.


### Ownership and assignees

Ownership is relative to the signed-in participant. An assignment takes precedence over authorship. An unassigned task belongs to its author. Structural ancestors in My follow the same identity check as every other row.

The shared blue and amber tokens are `#2057a0` and `#885000` in light mode, and `#91b6ff` and `#f1bd64` in dark mode. System mode uses the palette of the resolved theme. Task rows and event cards have a narrow leading accent. They omit the viewer's own name, show other assignees' display names, and show «Не назначен» on other users' unassigned tasks. Mobile rows put the assignee under the title within the existing compact row height. Long names wrap on event cards and can be read in full by assistive technology on task rows.

The calendar uses one blue circle for the viewer's events and one amber diamond for others' events. Mixed dates show both, and multiple events retain a compact total. The selected cell uses a tinted surface and outline to leave room for both marks. Localized day labels and pointer tooltips identify the represented categories and full count. Rows and cards expose ownership text to assistive technology. The status dot and label still describe progress, and selection and focus keep their own styling.

The read APIs include assignee display names even when a previously assigned account can no longer receive assignments. The calendar response also includes the task author and assignee UUIDs, so it can classify events independently of the task tree and its current snapshot.

## Technical debt and audit history

| ID | Status | Resolution, verification and remaining boundary |
|---|---|---|
| TD-001 | Resolved in 6.1 | Replaced split authorization and domain transactions with shared admission and exact-session locks through commit. PostgreSQL tests in [revocation characterization](../backend/tests/test_revocation_characterization.py) cover both orderings, crossed actor/assignee operations, rollback and competing invalidation. Stage 6.1 mutation evidence covers removed or premature locks. Already materialized responses may arrive after invalidation. |
| TD-002 | Resolved in 6.1 | Protected workspace reads require the initiating session binding. The SPA retires the old generation and drops late responses. [PostgreSQL](../backend/tests/test_session_binding.py), [multi-tab browser](../frontend/tests/e2e/session-hardening.spec.ts) and Stage 6.1 mutations cover stale bindings and same-user rotation. Disconnected tabs can retain previously delivered data until revalidation. |
| TD-003 | Resolved in 6.1 | Logout sends 204 without Set-Cookie. The same backend and browser suites prove only one concurrent logout succeeds and delayed logout cannot erase a newer same-user or different-user session. Stage 6.1 mutations detect restoring cookie deletion. |
| TD-004 | Open, low | Separate valid OAuth callbacks can create sibling sessions from the same incoming cookie. HTTP delivery order selects either still-valid admitted identity. A delayed sibling callback can sign the browser in after logout. In [signed-provider PostgreSQL tests](../backend/tests/test_auth.py), crossed bindings fail, logout removes its own row, and admission revocation invalidates the affected identity. Review before multi-account or private workspaces. Closure requires real-browser competing initiation and callback arrival tests, a defined winning intent, and preserved replay prevention and rotation. |

### Production audit findings

- **S62-001** Caddy enforces the API body and header budgets and request deadlines. Uvicorn caps concurrent work, PostgreSQL bounds normal statements, and containers have memory and process limits. Existing process-wide OAuth start and callback counters protect the backend but can be exhausted by a single client. Public per-client throttling depends on the ingress topology. No edge rate-limiting module is installed.
- **S62-002** The three production images were scanned and compatible fixes applied. See the [scan results](VERIFICATION.md#supply-chain-and-publication) for remaining reports and applicability. Repeat the scan for the actual target architecture and release images.
- **S62-003** TD-004 remains open.
- **S62-004** Resolved in Stage 6.4. The operator CLI uses a PostgreSQL 17 transaction budget and a separate connection deadline. Competing PostgreSQL transactions verified that revocation and cleanup failed with sanitized diagnostics while blocked, left the admission unchanged, and succeeded after the shared admission lock was released. The original application lock order remains in force.
- **S62-005** Run competing suites in separate databases or serially. Schema isolation alone shares the advisory lock keys.
- **S62-006** The initial checkout had no Git history. Its ignored local environment file stays private. Review canonical history if it becomes available.
- **S62-007** Deep recursive ancestry can vary with planner choice. Existing indexes, statement budget and iterative tree rendering remain in place.

### Regression contracts

Use live PostgreSQL for the permission matrix, constraints, idempotent replay, stale versions, hierarchy races, audit atomicity, assignee eligibility, and both orders of revocation, expiry, rotation and logout. Require 100% statement and branch coverage in models, task inputs, tasks and assignment service. The Stage 6.2 baseline was 362 PostgreSQL tests, 92 Vitest tests, 37 Playwright scenarios and 44 killed mutants. Browser coverage must exercise dirty drafts, conflicts, calendar reveal, session retirement, delayed cookie responses, desktop and mobile layout, and keyboard and permission behavior. Mock Google's HTTP boundary with signed tokens and preserve checks for issuer, audience and authorized party, expiry, issued-at, nonce, PKCE, verified email, subject binding and single-use state. Check that API, proxy and operator diagnostics omit credentials and private payloads.

The database login is the official PostgreSQL image bootstrap role and owns schema migrations. It has administrative privileges within this dedicated instance. The application does not provide multiple database tenants.

In production, startup holds a separate transaction-scoped migration advisory lock while upgrading to the application revision. That transaction runs before HTTP serving and acquires no application authorization advisory locks. An unknown future database revision or failed migration keeps the new backend out of service. Keep application and migration changes compatible when deploying updates. Use separate disposable infrastructure for downgrade testing.

Original reports and obsolete stage plans were archived locally outside the publication and build inputs. The [verification register](VERIFICATION.md) records the cleanup inventory and release checks.
