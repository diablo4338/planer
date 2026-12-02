<h1 align="center">Family Plan</h1>

<p align="center"><strong>Less remembering. More living. Plan together.</strong></p>

<p align="center">
  <img alt="React" src="https://img.shields.io/badge/React-334155?style=flat&amp;logo=react&amp;logoColor=white">
  <img alt="FastAPI" src="https://img.shields.io/badge/FastAPI-334155?style=flat&amp;logo=fastapi&amp;logoColor=white">
  <img alt="PostgreSQL" src="https://img.shields.io/badge/PostgreSQL-334155?style=flat&amp;logo=postgresql&amp;logoColor=white">
  <img alt="Docker" src="https://img.shields.io/badge/Docker-334155?style=flat&amp;logo=docker&amp;logoColor=white">
</p>

Family Plan brings everyday tasks, family events, and shared responsibilities into one place. Plan the grocery shop, book a family trip, or make sure someone remembers the kindergarten visit.

See what's coming up in the calendar, focus on your own tasks, or switch to the shared view to see what everyone has on their plate. From a quick errand to a holiday with lots of moving parts, everyone can see what needs doing and who's taking care of it.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/desktop-dark.webp">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/desktop-light.webp">
  <img alt="Family Plan desktop workspace with expanded household and vacation projects, color-coded owners, and a calendar showing three family events" src="docs/assets/desktop-light.webp" width="1440" height="900">
</picture>

## Key features

- **Shared family workspace.** Plan activities together and assign responsibilities to family members.
- **Projects and nested tasks.** Break bigger plans into manageable steps and track what's open, in progress, or done.
- **My tasks and All tasks.** Focus on your own responsibilities or see the whole workspace. Blue marks your tasks, and amber marks tasks owned by others.
- **Integrated calendar.** See upcoming appointments and activities, then jump directly to their tasks.
- **Desktop, tablet, and mobile.** Use Family Plan in your browser and choose a light, dark, or system theme.
- **Self-hosted and private.** Keep family data on your own infrastructure and control access through a Google sign-in allowlist.

## On your phone

<p align="center">
  <img src="docs/assets/mobile-tasks.webp" alt="Mobile task tree with the Household project expanded and tasks assigned to Maya, Alex, and Nina" width="37%">
  <img src="docs/assets/mobile-calendar.webp" alt="Mobile calendar showing grocery shopping, a park visit, and family dinner with blue and amber ownership markers" width="37%">
</p>

The screenshots show the Russian interface with English example tasks and fictional family members.

## Technical documentation

- [Deployment through Portainer](#deploy-through-portainer), including [VPN and central Caddy](#3-configure-central-caddy), [Google OAuth](#1-prepare-dns-vpn-and-google-oauth)
- [Environment variables](#environment-variables) and [administration](#administration), including [logs and health](#lifecycle-health-and-logs), [migrations](#database-and-migrations), and [account management](#accounts-and-sessions)
- [Release updates and rollback](#release-updates-and-rollback), [troubleshooting](#troubleshooting), and [data persistence](#data-and-operational-limits)
- [User guide](#user-guide), [local development](#local-development), and [regression checks](#development-checks)

The production stack contains PostgreSQL, a FastAPI backend, and an application Caddy serving the React frontend.

## Environment variables

Enter deployment values under **Stack → Environment variables** in Portainer. For a Compose CLI deployment, put the same entries in a private `.env.production` file and use `--env-file .env.production`. Keep secrets out of Git, build arguments and frontend variables. Portainer and Docker administrators can inspect container environments. Compose dotenv values containing literal dollar signs can be single-quoted. In Portainer, enter secret values in the UI as individual values and preserve the exact characters.

A plain `restart` keeps the container's old environment. Apply environment edits by updating the stack so Compose recreates the affected containers. A rebuild produces new image contents and also requires redeployment to take effect.

| Variable | Scope and purpose | Required | Default | Example | Sensitive | Apply a change |
|---|---|---|---|---|---|---|
| `POSTGRES_DB` | Production and dev. Database name used by PostgreSQL and the backend | Yes | None | `family_plan` | No | Coordinate the database and backend first, then recreate affected containers. On an existing volume this setting does not rename or create a database. |
| `POSTGRES_USER` | Production and dev. PostgreSQL bootstrap role and backend login | Yes | None | `family_plan` | No | Coordinate the role and privileges in the existing database before recreating containers. Startup does not rename or replace roles on an existing volume. |
| `POSTGRES_PASSWORD` | Production and dev. PostgreSQL bootstrap password and backend login password | Yes | None | `REPLACE_DATABASE_PASSWORD` | Yes | On an existing volume, change the role password in PostgreSQL first, then redeploy with the matching value. A container recreation alone does not rotate it. |
| `PUBLIC_ORIGIN` | Dev Compose override. Exact browser-visible origin for OAuth and request validation. Omit paths and trailing slash. Production pins `https://planer.smart-watering.org` in Compose. | No | `http://127.0.0.1` with `APP_PORT` | `http://127.0.0.1:8082` | No | Recreate the dev backend and update the dev Google callback if used. |
| `GOOGLE_CLIENT_ID` | Production and dev. Google OAuth web client identifier | Production only | Empty in dev | `REPLACE_GOOGLE_CLIENT_ID` | No | Recreate backend. |
| `GOOGLE_CLIENT_SECRET` | Production and dev. Google OAuth web client secret | Production only | Empty in dev | `REPLACE_GOOGLE_CLIENT_SECRET` | Yes | Recreate backend. |
| `SESSION_LIFETIME_SECONDS` | Production and dev. Absolute lifetime of new sessions, 60 to 2592000 seconds | No | `604800` | `86400` | No | Recreate backend. Existing sessions retain their expiry. |
| `OPERATOR_DB_TIMEOUT_SECONDS` | Production stack and operator CLI. Transaction budget from 1 to 60 seconds. The separate connection deadline is 3 seconds. | No | `10` | `15` | No | Recreate backend for a stack-wide change. For a single command set it in the backend console or with `docker compose exec -e`. |
| `VITE_WORKSPACE_TIMEZONE` | Production build and dev. IANA timezone used to determine Today in the calendar | No | `Europe/Berlin` | `Europe/Berlin` | No. Included in browser assets. | Production rebuild and redeploy Caddy. Dev recreate the Vite container. |
| `PROXY_BIND_IP` | Production. VPN IPv4 address assigned to the application Docker host | Yes | None | `192.0.2.10` (replace with VPN IPv4) | No | Recreate Caddy and update the central proxy upstream. |
| `PROXY_PORT` | Production. Host TCP port reachable from central Caddy | No | `8080` | `18080` | No | Recreate Caddy and update the central proxy upstream. |
| `APP_PORT` | Dev Compose only. Published loopback port | No | `8080` | `8082` | No | Recreate Caddy and backend. Update any explicit dev origin and Google callback. |
| `GOOGLE_REDIRECT_URI` | Dev Compose override, also recognized by the backend. It must equal the configured origin plus `/api/auth/callback`. | No | Derived from `PUBLIC_ORIGIN` | `http://127.0.0.1:8082/api/auth/callback` | No | Recreate backend. In production the backend derives it from the origin. |
| `APP_ENV` | Internal backend setting fixed by Compose. Enables production configuration and secure cookie behavior. | Set by Compose | `production` in production, `development` in dev | `production` | No | Keep the value from the chosen Compose file. |
| `POSTGRES_HOST` | Internal backend setting. Hostname of the PostgreSQL service. | Set by Compose | `db` | `db` | No | If launching outside Compose, restart that backend with the correct database hostname. |
| `ENABLE_OPENAPI` | Internal backend switch for `/api/openapi.json`. Enabled by dev Compose. | No | Disabled unless set to `1` | `1` (dev only) | No | Recreate backend if running outside Compose. Keep disabled in production. |
| `API_PROXY_TARGET` | Vite dev only. Backend URL for relative API requests. Dev Compose sets `http://backend:8000` and enables container binding and polling. | No | `http://127.0.0.1:8000` outside Compose | `http://backend:8000` | No | Restart Vite or recreate the dev frontend container. |
| `API_SCHEMA_URL` | Developer tool. Source endpoint for `npm run api:sync` and `npm run api:check`. | No | `http://127.0.0.1:8080/api/openapi.json` | `http://127.0.0.1:8082/api/openapi.json` | No | Rerun the command. |
| `API_OUTPUT` | Developer tool. Orval output directory for direct generation. The sync and check scripts set it internally. | No | `src/api/generated` | `src/api/generated` | No | Rerun Orval. |
| `PLAYWRIGHT_BASE_URL` | Developer tool. Browser test origin. The verification runner supplies its own base URL. | No | `http://127.0.0.1:8080` | `http://127.0.0.1:8082` | No | Rerun Playwright. |
| `PLAYWRIGHT_CHANNEL` | Developer tool. Installed browser channel. | No | Playwright Chromium, or Edge in the verification runner | `msedge` | No | Rerun the browser tool. |

Fixture variables and image bootstrap settings are managed by their tooling. They are outside the operator configuration contract. No separate session signing key is required.

## Deploy through Portainer

### 1. Prepare DNS, VPN and Google OAuth

1. Point the public A record for `planer.smart-watering.org` to the central Caddy's public address. Publish an AAAA record only if that ingress also serves IPv6. Keep the backend VPN address out of public DNS. Ensure the central Caddy can obtain a certificate for the domain and is reachable on its intended public ingress.
2. On the application Docker host, run `ip -4 addr show` on Linux and identify its VPN IPv4 address. Choose an unused TCP port, for example `18080`. Allow traffic to that address and port from the central Caddy's VPN peer only. Verify the restriction from permitted and unpermitted networks on the target. Keep the VPN interface up before stack startup.
3. In Google Auth Platform, configure branding and audience. Create a **Web application** OAuth client and add exactly `https://planer.smart-watering.org/api/auth/callback` under authorized redirect URIs. This server-side flow uses `openid email profile` and needs no JavaScript origin entry. For a Google app in Testing, add the intended users to Google's test-user list as well as the application's separate allowlist.

### 2. Deploy the Git stack

Use Docker Standalone, an endpoint that supports Compose builds from the Git checkout, and a stable stack name such as `family-plan`. Production health checks use `start_interval`, which requires Docker Engine 25.0 or later and Compose 2.20.2 or later. Portainer Server connected to the application host's local Docker socket is the supported route. Some remote Agent endpoints reject Compose builds. [Portainer Git deployment](https://docs.portainer.io/user/docker/stacks/add), [Portainer remote build limitation](https://docs.portainer.io/faqs/known-issues/docker-compose-files-including-build-steps-fail), [Docker healthcheck options](https://docs.docker.com/reference/dockerfile/#healthcheck), [Compose healthcheck](https://docs.docker.com/reference/compose-file/services/#healthcheck)

1. Open **Stacks → Add stack → Git repository**. Enter the repository URL, reference such as `refs/heads/main`, and repository credentials if needed.
2. Set **Compose path** to `compose.yml`. Leave **Additional paths** empty and relative path volumes disabled. When updating an existing stack, remove any previously configured additional path and keep the same stack name to retain the PostgreSQL volume.
3. Enter the following environment settings. If importing them from a file, use a private local copy and replace all placeholders first.

```dotenv
POSTGRES_DB=family_plan
POSTGRES_USER=family_plan
POSTGRES_PASSWORD=REPLACE_DATABASE_PASSWORD
GOOGLE_CLIENT_ID=REPLACE_GOOGLE_CLIENT_ID
GOOGLE_CLIENT_SECRET=REPLACE_GOOGLE_CLIENT_SECRET
SESSION_LIFETIME_SECONDS=604800
OPERATOR_DB_TIMEOUT_SECONDS=10
VITE_WORKSPACE_TIMEZONE=Europe/Berlin
PROXY_BIND_IP=192.0.2.10
PROXY_PORT=18080
```

`192.0.2.10` is a documentation-only placeholder. Replace it with the application Docker host's VPN IPv4. Do not bind to `0.0.0.0` or the public interface for this topology. PostgreSQL and FastAPI remain unpublished. The VPN carries the internal HTTP hop, while the browser uses only the public HTTPS origin.

4. Select **Deploy the stack**. On an empty volume PostgreSQL creates the configured database and login. After PostgreSQL accepts TCP connections, the backend validates its settings and applies migrations under an advisory lock before opening HTTP. A failed migration keeps the new backend unhealthy and rolls back the migration transaction. Check container logs if `db`, `backend` or `caddy` fails to become healthy.

### 3. Configure central Caddy

On the central Caddy host, substitute the same application VPN IP and port you configured in Portainer. Test upstream routing from the central proxy's network context before enabling the site.

```sh
curl -fsS --connect-timeout 5 -H 'Host: planer.smart-watering.org' http://192.0.2.10:18080/api/health
```

Expect `{"status":"ok"}`. In the central Caddyfile, add the following site block.

```caddyfile
planer.smart-watering.org {
	log_skip
	reverse_proxy http://192.0.2.10:18080 {
		header_up Host planer.smart-watering.org
	}
}
```

Keep the incoming API paths and browser Origin intact. Do not rewrite `/api` or disable production HTTPS and cookie checks. `log_skip` skips this site's access logging on Caddy versions with that directive. Avoid any other logging layer that records callback query strings, cookies or authorization headers. Validate and reload the central configuration where the central Caddy is managed. On a typical host-level Linux installation:

```sh
sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo systemctl reload caddy
```

Reload only after validation succeeds. If central Caddy runs in a container, run the reachability test from its network namespace and use that installation's reload procedure. Container loopback belongs to that container. The host VPN address must be reachable through its routing and firewall. [Caddy reverse proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy), [Caddy access log exclusion](https://caddyserver.com/docs/caddyfile/directives/log_skip)

### 4. Admit the first account and verify externally

In Portainer, open the stack's **backend** container, choose **Console**, start `/bin/sh` and run:

```sh
python -m app.manage_accounts add owner@example.com
python -m app.manage_accounts list
```

Use the actual Google email address. Before first sign-in, expect `enabled unbound`. The first verified sign-in binds the account to its Google identity. Then verify from a browser-facing client:

```sh
curl -fsS https://planer.smart-watering.org/api/health
curl -sS -o /dev/null -w '%{http_code}\n' https://planer.smart-watering.org/api/tasks
```

Expect `{"status":"ok"}` and `401`. Open the HTTPS site, sign in with the admitted account, confirm that the workspace opens and that `list` now shows `enabled bound`. Verify logout and try an unlisted account in a private browser window. For a valid allowlist test, the unlisted account must also be allowed through Google's Testing audience if that restriction is enabled.

The standalone production stack, HTTP upstream listener, persistence and operator commands were exercised locally using a loopback binding. The selected Portainer endpoint, VPN routing and exposure, central proxy, public DNS/certificate and real Google OAuth must be checked on the target.

## Administration

### Where to run commands

For a Git-managed Portainer stack, use **Stacks** for lifecycle actions and **Containers** for status, logs and console. In a container console select `/bin/sh`. Host Docker and Compose commands belong on a machine with Docker access to the target and the matching Compose files and environment. They do not run inside the application containers.

For the CLI examples below, run from the matching release checkout in a POSIX shell. Set the project name to the existing stack name.

```sh
fp() {
    docker compose --env-file .env.production -p family-plan -f compose.yml "$@"
}
```

For a Portainer-managed stack, perform updates in Portainer to keep its desired Git reference and environment aligned.

### Lifecycle, health and logs

| Action | Docker Compose host command | Portainer equivalent | Expected result and effect on data |
|---|---|---|---|
| Validate settings | `fp config --quiet` | Review variables and the Compose paths before deployment | Exit 0 when settings interpolate and Compose validates them. No writes. Prefer quiet validation to avoid printing resolved secrets. |
| Start or reconcile | `fp up -d --wait --wait-timeout 120` | **Stacks → family-plan → Start** or deploy the stack | Starts services and waits for health. First startup initializes the database. A new backend applies pending migrations. |
| Stop | `fp stop` | **Stacks → family-plan → Stop** | Stops services. Existing containers and volumes are retained. |
| Restart one service | `fp restart backend` | Select the service container and choose **Restart** | Briefly interrupts that service and keeps its environment and volumes. Backend startup checks migrations again. Restarting `db` interrupts active database requests. |
| Rebuild and deploy | `fp build backend caddy` then `fp up -d --wait --wait-timeout 120` | Pull and redeploy the Git stack when build is supported | Rebuilds from the checked-out release, then recreates affected services. The build alone changes no running container or database. The deployment can apply migrations. |
| Check status and binding | `fp ps -a` and `fp port caddy 8080` | Inspect stack containers, health and published ports | Expect three healthy services and the intended Caddy binding. No writes. |
| Inspect recent logs | `fp logs --tail 100 db backend caddy` | **Containers → service → Logs** | Prints recent stdout/stderr. No database writes. Keep logs private. |
| Follow logs | `fp logs -f --tail 50 backend caddy` | Enable auto-refresh under **Logs** | Streams output. Ctrl+C stops following and leaves services running. |
| Check public health | `curl -fsS https://planer.smart-watering.org/api/health` | Run from a host or client that reaches the public ingress | Expect `{"status":"ok"}`. The health check performs a database query without modifying data. |
| Isolate the application Caddy API path | `fp exec caddy wget -qO- http://127.0.0.1:8081/api/health` | Run the same `wget` command in the **caddy** console | Expect `{"status":"ok"}`. Checks application Caddy, backend and database without going through the VPN, public DNS or central Caddy. |

During normal operation, Docker checks PostgreSQL TCP readiness, backend HTTP and database access, and SPA delivery through application Caddy once per minute each. Two consecutive failures mark a service unhealthy, typically 1–2 minutes after the fault begins, or up to roughly 2 minutes 16 seconds if both checks time out. During startup, checks run every 5 seconds until the first success or the end of the startup period. The startup periods are 30 seconds for PostgreSQL and Caddy and 65 seconds for the backend.

The backend probe is a standalone binary and requires HTTP 200 from `/api/health`. It is the only Docker check that runs SQL. If Caddy is healthy but API requests fail, use the internal API path check above to test its upstream route.

After deploying through Portainer, verify that the target Engine received both intervals. For each of the three containers, run `docker inspect --format '{{.Config.Healthcheck.Interval}} {{.Config.Healthcheck.StartInterval}} {{.State.Health.Status}}' CONTAINER` on the Docker host. Once startup completes, expect `1m0s 5s healthy`.

### Database and migrations

In the Portainer **db** console, run the following. With Compose enter that console using `fp exec db sh` and run the same commands.

```sh
pg_isready -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"
psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c 'SELECT current_database(), current_user;'
```

Expect `accepting connections`, followed by the database and role names. These checks are read-only. They confirm local database readiness and access, while `/api/health` also tests connectivity and credentials from the backend.

Use `fp exec backend alembic current --check-heads` or run `alembic current --check-heads` in the Portainer **backend** console. It prints the current Alembic revision and exits successfully when the release's head is applied. It is read-only. If there is a startup loop and console access is unavailable, inspect backend logs before attempting any manual operation.

For an explicitly authorized retry, use `fp exec backend python -m app.startup` or run `python -m app.startup` in the **backend** console. This uses the same production migration lock and time limits as normal startup. It writes schema changes if migrations are pending and logs success when at head. Use the intended release image and database, during a maintenance window. On a Compose-managed stack with a stopped or failing backend and a healthy database, `fp run --rm --no-deps backend python -m app.startup` uses the same settings in a one-off container. Normal releases need only automatic startup migrations. Never use `alembic downgrade` or `alembic stamp` to get past a production startup failure.

### Accounts and sessions

In the Portainer **backend** console run the command as shown. From Compose use `fp exec backend` before it.

| Backend console command | Purpose and expected behavior | Persistent effect |
|---|---|---|
| `python -m app.manage_accounts add owner@example.com` | Admit the Google email. Successful add is silent. Confirm with `list`. | Enables admission. A new entry is bound to the Google identity at first verified sign-in. |
| `python -m app.manage_accounts list` | Lists email, `enabled` or `revoked`, and `bound` or `unbound`. Treat the list as private. | Read-only. |
| `python -m app.manage_accounts revoke owner@example.com` | Disable access. Successful revoke is silent. An absent address produces a nonzero exit. | Invalidates that account's sessions and preserves its task and assignment history. |
| `python -m app.manage_accounts add owner@example.com` | Re-enable a revoked address. Confirm `enabled` with `list` and have the account sign in again. | Preserves its identity binding. Old sessions stay invalid. |
| `python -m app.manage_accounts cleanup` | Prints counts for expired sessions and OAuth states removed. | Removes expired records. Current sessions and tasks are retained. |

A blocked command exits nonzero with a retry message and its transaction rolls back. Once blocking work finishes, retry the original command and verify admission with `list`. For an intentional one-off override use `fp exec -e OPERATOR_DB_TIMEOUT_SECONDS=20 backend python -m app.manage_accounts cleanup`, or in the backend console run `OPERATOR_DB_TIMEOUT_SECONDS=20 python -m app.manage_accounts cleanup`.

### Inspect database lock contention

Open the **db** console or run `fp exec db sh`. Start a read-only diagnostic session with `psql -X -U "$POSTGRES_USER" -d "$POSTGRES_DB"`, then run:

```sql
SELECT a.pid AS waiting_pid,
       a.wait_event_type,
       a.wait_event,
       pg_blocking_pids(a.pid) AS blocked_by,
       now() - a.query_start AS waiting_for
FROM pg_stat_activity AS a
WHERE a.datname = current_database()
  AND cardinality(pg_blocking_pids(a.pid)) > 0
ORDER BY a.query_start;
```

Rows identify active blockers by process ID and wait type. Zero rows means nothing was blocked when sampled. Run while the command is waiting. To see how long an identified PID has held a transaction, substitute that PID into `SELECT pid, state, now() - xact_start AS transaction_age FROM pg_stat_activity WHERE pid = 12345;`. Leave the diagnostic session with `\q`. Wait for the originating operation to finish or coordinate with its owner. Do not terminate PostgreSQL sessions as a routine retry procedure, and do not bypass the admission CLI with ad hoc writes.

## Release updates and rollback

1. Verify the release, its image changes and its migration compatibility. Commit and push the approved changes to the branch Portainer tracks, for example `git push origin main` from the release checkout. For first publication, review the staged files for secrets, generated client inputs and accidental local artifacts before committing and pushing.
2. In Portainer open the existing stack and choose **Pull and redeploy**. Confirm the intended Git revision was built and the resulting containers were recreated. Keep the same stack name and volumes.
3. Watch backend logs for successful startup and migrations. Check `alembic current --check-heads`, all container health, public HTTPS health and 401 protection. Sign in and verify an existing task and admission. An unchanged image tag or a simple restart does not apply new Git source.
4. If the release fails, keep the volumes and inspect the failing service before retrying. If the database stayed at an earlier compatible revision, redeploy the last reviewed Git revision or immutable image tags. If a newer schema revision was committed, confirm compatibility first. The older backend can refuse to start when it sees an unknown revision. The safe recovery is usually a corrected forward release when compatibility is uncertain.

Do not use `docker compose down --volumes`, prune or remove volumes, reset PostgreSQL, delete the stack as a troubleshooting step, or manually downgrade production to complete an ordinary update. Keep the `postgres-data` volume attached.

## Troubleshooting

Start with `fp ps -a` and `fp logs --tail 100 db backend caddy`, or the equivalent container views in Portainer. Compare the public probe, the VPN upstream probe with the expected Host, and the internal Caddy health probe to locate the failing hop.

| Symptom | Likely cause and diagnosis | Corrective action |
|---|---|---|
| Stack fails to create or start | Missing mandatory variables, an endpoint without Git build support, a port conflict, or an address the host does not own. Check Portainer deployment output, `fp config --quiet` and `ip -4 addr show` on Linux. | Supply the deployment values. Use an endpoint that supports Compose builds from the Git checkout. Choose the correct VPN address and an unused port. |
| Backend unhealthy or restarting | Missing OAuth settings, an invalid HTTPS origin, unavailable database or failed migration. Read backend and db logs and use the database checks above. | Correct the failing dependency or setting, recreate affected containers and wait for health. |
| PostgreSQL connection failure | DB initializing, restarting or inaccessible from backend. Compare `pg_isready`, local `psql`, and `/api/health`. | Wait for TCP readiness, inspect the db logs and keep both services in the same stack. DB readiness alone does not verify the backend's login. |
| DB rejects credentials or database name | Settings differ from the role or database on the existing volume. Local `psql` can succeed even when the backend's password is wrong. | Restore the values for the existing database, or perform a coordinated credential or database change. Recreate the backend with matching settings. Keep the volume intact. |
| Migration failure | A lock, incompatible revision, missing DB privileges or failed SQL. Inspect startup logs, check revision and run the lock query. | Fix the cause, then redeploy the intended release or retry the guarded migration. Leave the volume and revision metadata intact. |
| Google `redirect_uri_mismatch` | Google client has a different scheme, host, port, path or OAuth client ID. Compare the authorized URI to `https://planer.smart-watering.org/api/auth/callback`. | Correct the OAuth client registration or the production settings. Recreate backend and start a fresh sign-in. |
| Google account rejected | Google Testing audience excludes the user, the local admission is missing or revoked, or a different Google identity is already bound. Use the Google error screen and the CLI `list` output to locate the restriction. | Admit or re-enable the exact verified address and use the intended Google account. Re-enabling preserves the existing identity binding. |
| HTTP 401 | Session is absent, expired, revoked or replaced. A command-line probe without login should get 401 for protected routes. | Sign in again through the configured public HTTPS origin. If recurring, verify cookie delivery and admission. Avoid copying cookies or tokens into diagnostics. |
| HTTP 403 | Task permission denied, session binding changed in another tab, or the exact Origin/CSRF check failed. Inspect the response's error code. | For permissions check effective ownership. For session binding, return to the active workspace or sign in again. For Origin, use the public URL and preserve Origin through the proxy. |
| HTTP 429 | OAuth initiation or callback exhausted its application process-wide minute budget. Central ingress may impose its own limits. | Allow the budget to reset and retry once. Check ingress policy for repeated exhaustion. Avoid rapid repeated sign-in attempts. |
| HTTP 421 or wrong host/Origin | Central Caddy forwards an unexpected Host, public URL differs from `PUBLIC_ORIGIN`, or the central TLS listener has the wrong site configured. | Make DNS, Google callback, browser URL, and `PUBLIC_ORIGIN` agree. Forward `Host: planer.smart-watering.org` upstream. |
| HTTP 502 or central Caddy cannot connect | Wrong upstream port, VPN route or firewall, or application proxy/backend down. Run the VPN upstream curl from the central Caddy network context, then the internal application Caddy probe. | Fix the unavailable hop. Compare `fp port caddy 8080` with the central configuration. Validate and reload central Caddy after correcting the upstream. |
| Incorrect VPN binding | Wrong interface address or loopback used for a remote central proxy. Check the app host's VPN IPv4 and the published binding. | Bring up the VPN, set `PROXY_BIND_IP` to the app host's VPN IPv4, and recreate Caddy. Restrict reachability to the central peer. |
| HTTP 503 | `/api/health` reports database unavailability, OAuth is unavailable, or an ingress/backend request budget was exceeded. Check path, response and logs. | Restore DB connectivity or check the OAuth credentials and outbound Google connectivity. Let temporary saturation subside before retrying. |
| Operator timeout | Admission or migration-related database work is holding a lock. Run the lock query while the affected command is waiting. | Let the blocker finish, retry, and verify the result. The failed operator transaction rolls back. |
| Update fails | Wrong Git reference, stale images, invalid configuration or incompatible migration. Compare expected release tags, logs, status and DB revision. | Fix and redeploy the existing stack. Use the rollback rules above if restoring a prior application release. |

## User guide

- **Sign in and out.** Open the HTTPS site and select **Войти через Google**. Use an account admitted by the administrator. Use the profile menu to log out. Logout invalidates the current server session. Other tabs revalidate when they observe the change.
- **Create and organize tasks.** Use **Задача** for a root task, which acts as a project. To nest a task, pick its parent in the form or use **Подзадача** from the parent task. Expand a branch with its chevron and select a row to open details.
- **Edit and assign.** Use **Изменить** when available. The assignee is the effective owner. If unassigned, the author is the owner. The owner can edit task details and change status. The author and current assignee can change or clear the assignee. A user with assignment-only rights sees the other fields read-only. Only currently eligible users can receive new assignments.
- **Colors and filters.** Blue marks your tasks, amber marks others' tasks. Calendar markers use a blue circle for yours and an amber diamond for others'. Status has its own label and color. **Мои** shows tasks you own and ancestor rows needed to reach them. **Все** shows the shared workspace. Ancestor rows shown only for context do not add events to **Мои**. Creating a task outside the current filter offers an explicit switch to **Все**.
- **Status and calendar.** Use the status actions in task details to switch between **Открыта**, **В работе** and **Готова**. Changing a parent does not change its children's statuses. A date with no time is an all-day event. Adding a time uses the workspace's wall-clock time. Select a calendar event to reveal its task, or switch to **Все** if prompted. Clearing the event date also clears its dependent fields.
- **Conflicts and drafts.** If someone edited the task first, the form keeps your draft and shows the conflict. Review the newer data before replacing the draft. When an ordinary action would leave a dirty form, choose to continue editing, discard, or save and continue. A failed save keeps the draft. The browser may warn on reload or close. Drafts only live in memory, and confirmed retirement of a session clears that session's workspace and draft.

## Data and operational limits

PostgreSQL stores its data at `/var/lib/postgresql/data` in the Compose volume `postgres-data`, normally named `family-plan_postgres-data` for that stack. It contains tasks, admissions, session state and migrations. Central Caddy manages its own certificate storage on the VPN gateway. The application stack has just one persistent volume.

Stopping, restarting or recreating containers with the same project and volume mappings preserves the data. Removing containers or running ordinary `docker compose down` retains named volumes. Stack deletion removes services and can remove associated volumes if the removal action includes them. Check the volume list before any approved removal. Deleting the PostgreSQL volume destroys its data, and the next deployment initializes a new database. A different project name can also make the app appear empty by selecting a different volume.

Backup, restore, monitoring and alerting infrastructure are intentionally excluded. The application provides no recovery after storage or host failure. Use Portainer logs, `docker compose logs`, and health checks for operation. Built-in production logs use the Docker `local` driver with three 10 MB files per container.

OAuth uses process-wide limits of 60 initiations and 120 callbacks per minute. Per-client throttling is a central ingress decision. **TD-004** remains open. If two valid Google sign-ins finish concurrently in one browser, the last cookie delivered can select the other admitted identity, including after logging out of an earlier response. A revoked server session stays invalid. See the [architecture](docs/ARCHITECTURE.md#technical-debt-and-audit-history) for deeper security details, the [specification](docs/SPECIFICATION.md) for business rules, and the [verification register](docs/VERIFICATION.md) for release evidence.

<details>
<summary>Developer setup and regression checks</summary>

## Local development

Use Linux containers with Docker Compose v2. Copy `.env.dev.example` to `.env` for a new setup. Keep an existing local `.env` and volume. Run from the project root.

```sh
docker compose -f compose.dev.yml config --quiet
docker compose -f compose.dev.yml up --build --wait
docker compose -f compose.dev.yml exec backend alembic upgrade head
docker compose -f compose.dev.yml logs -f backend frontend
```

Open `http://127.0.0.1:8080/`. Change `APP_PORT` for a port conflict. Vite and Uvicorn reload mounted source changes through the local Caddy ingress. Rebuild for dependency or image configuration changes. Use `docker compose -f compose.dev.yml down` to stop while retaining data.

## Development checks

Run backend checks in a disposable Compose project and database. In this POSIX shell example the database settings come from the local-development example, with the database name overridden. In PowerShell use `$env:POSTGRES_DB = 'family_plan_stage2_test'`.

```sh
export POSTGRES_DB=family_plan_stage2_test
docker compose --env-file .env.dev.example -p family-plan-test -f compose.dev.yml up -d --wait db
docker compose --env-file .env.dev.example -p family-plan-test -f compose.dev.yml run --build --rm --no-deps backend sh -c 'ruff check . && ruff format --check . && mypy app migrations tests && pytest -q -W error --cov && coverage report --include=app/models.py,app/task_inputs.py,app/tasks.py,app/assignment_service.py --fail-under=100'
docker compose --env-file .env.dev.example -p family-plan-test -f compose.dev.yml run --rm --no-deps backend sh -c 'alembic upgrade head && alembic check && alembic downgrade base && alembic upgrade head && alembic current --check-heads && alembic check'
unset POSTGRES_DB
```

Only use downgrade in a disposable database. For backend mutation checks run `python -m tests.mutation_audit /tmp/mutation.json` in the same disposable backend container. Also run `tests.assignment_mutation_audit`, `tests.security_mutation_audit` and `tests.session_mutation_audit` with their own output paths, serially or in distinct databases. Avoid concurrent pytest or mutation runners in one database.

Use Node 24 locally. From `frontend/` run:

```sh
npm ci
npm run lint
npm run format:check
npm run typecheck
npm test
npm run build
npm run api:check
```

With the development stack running, `npm run api:sync` exports and validates OpenAPI, then regenerates the Orval client. Review the OpenAPI snapshot and generated client/model changes together. `API_SCHEMA_URL` can point to an alternate local development port. Use `npm.cmd` in PowerShell if script execution is disabled.

On Windows, run the PostgreSQL-backed browser checks from the root with Edge installed or set `PLAYWRIGHT_CHANNEL` to a supported installed channel. The runners use synthetic credentials and their own Compose projects and volumes.

```powershell
powershell -NoProfile -File tools/verification/verify-proxy.ps1
powershell -NoProfile -File tools/verification/verify-browser.ps1 -Calendar -Stage51Reports -ReportDirectory .verification/browser/full
powershell -NoProfile -File tools/verification/verify-browser.ps1 -Ownership -ReportDirectory .verification/browser/ownership
powershell -NoProfile -File tools/verification/verify-browser.ps1 -SessionHardening -ReportDirectory .verification/browser/hardening
node tools/audit/mutate-frontend.mjs .verification --session-hardening
```

The browser suite requires frontend dependencies from `npm ci`. For standalone scaffold checks install Chromium with `npx playwright install chromium` and run `npm run test:e2e -- tests/e2e/scaffold.spec.ts` against the local stack. The audit SQL and gate measurement script are developer diagnostics for disposable PostgreSQL only.

</details>
