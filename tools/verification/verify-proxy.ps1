$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '../..')
$project = 'family-plan-stage2-smoke'
$c = @('-p', $project, '--env-file', '.env.dev.example', '-f', 'compose.dev.yml')
$existing = docker volume ls --quiet --filter "label=com.docker.compose.project=$project"
if ($LASTEXITCODE -or $existing) { throw 'Smoke project must start with disposable volumes absent' }
$env:APP_PORT = '8081'
$env:PUBLIC_ORIGIN = 'http://127.0.0.1:8081'
$env:POSTGRES_DB = 'family_plan_stage2_test'
$env:POSTGRES_USER = 'family_plan'
$env:POSTGRES_PASSWORD = 'stage2-fixture-db-only'
$env:GOOGLE_CLIENT_ID = 'stage2-fixture-client'
$env:GOOGLE_CLIENT_SECRET = 'stage2-fixture-secret'
$env:GOOGLE_REDIRECT_URI = 'http://127.0.0.1:8081/api/auth/callback'

function Compose-Run {
    docker compose @c @args
    if ($LASTEXITCODE) { throw "Compose command failed: $($args[0])" }
}
try {
    Compose-Run config --quiet
    Compose-Run up --build --wait --wait-timeout 120
    $before = Compose-Run exec -T db psql -U family_plan -d family_plan_stage2_test -At -c "SELECT count(*) FROM pg_tables WHERE schemaname = current_schema()"
    if ($before -ne '0') { throw 'Expected a clean PostgreSQL schema' }
    Compose-Run exec -T backend alembic upgrade head
    Compose-Run exec -T backend alembic check
    Compose-Run exec -T backend alembic downgrade 0001_task_domain
    $base = Compose-Run exec -T db psql -U family_plan -d family_plan_stage2_test -At -c "SELECT to_regclass('tasks') IS NOT NULL AND to_regclass('sessions') IS NULL AND to_regclass('allowed_accounts') IS NULL AND to_regclass('oauth_states') IS NULL"
    if ($base -ne 't') { throw 'Expected Stage 1 schema after authentication downgrade' }
    Compose-Run exec -T backend alembic upgrade head
    Compose-Run exec -T backend alembic current --check-heads
    Compose-Run exec -T db psql -U family_plan -d family_plan_stage2_test -v ON_ERROR_STOP=1 -c "\d+ allowed_accounts" -c "\d+ sessions" -c "\d+ oauth_states" -c "SELECT 1"
    Compose-Run exec -T caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
    Compose-Run exec -T backend python -m app.manage_accounts add proxy@example.test
    Compose-Run exec -T backend python -m app.manage_accounts list

    $env:STAGE2_PROXY_TOKEN = Get-Content tools/verification/seed-proxy-session.py -Raw | docker compose @c exec -T backend python -
    if ($LASTEXITCODE -or !$env:STAGE2_PROXY_TOKEN) { throw 'Failed to seed proxy test session' }
    python tools/verification/proxy-smoke.py
    if ($LASTEXITCODE) { throw 'Proxy smoke failed' }
    Compose-Run exec -T backend python -m app.manage_accounts revoke proxy@example.test
    Compose-Run exec -T backend python -m app.manage_accounts cleanup
    $serviceLogs = docker compose @c logs --no-color backend caddy 2>&1
    if ($LASTEXITCODE) { throw 'Failed to inspect service logs' }
    if ($serviceLogs -match 'stage2-fixture-secret|stage2-synthetic-callback-code' -or
        ($serviceLogs -join "`n").Contains($env:STAGE2_PROXY_TOKEN)) {
        throw 'Sensitive test material appeared in application or proxy logs'
    }
    'Backend and Caddy logs did not contain the test code, session token, or fixture secret.'
} finally {
    Remove-Item Env:STAGE2_PROXY_TOKEN -ErrorAction SilentlyContinue
    Compose-Run down --volumes
}
