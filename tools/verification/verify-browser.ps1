param([switch]$Keep, [switch]$SessionIsolation, [switch]$TaskEditing, [switch]$Calendar,
      [switch]$Ownership, [switch]$BeforeOwnership, [switch]$Stage51Reports,
      [string]$ReportDirectory, [switch]$SessionHardening)
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '../..')
$project = 'family-plan-stage3-demo'
$c = @('-p', $project, '--env-file', '.env.dev.example', '-f', 'compose.dev.yml')
$existing = docker volume ls --quiet --filter "label=com.docker.compose.project=$project"
if ($LASTEXITCODE -or $existing) { throw 'The demo project needs a fresh, dedicated volume' }
$env:APP_PORT = '8082'
$env:PUBLIC_ORIGIN = 'http://127.0.0.1:8082'
$env:POSTGRES_DB = 'family_plan_stage3_demo'
$env:POSTGRES_USER = 'family_plan'
$env:POSTGRES_PASSWORD = 'stage3-demo-db-only'
$env:GOOGLE_CLIENT_ID = 'stage3-demo-client'
$env:GOOGLE_CLIENT_SECRET = 'stage3-demo-secret'
$env:GOOGLE_REDIRECT_URI = 'http://127.0.0.1:8082/api/auth/callback'
$env:PLAYWRIGHT_BASE_URL = $env:PUBLIC_ORIGIN
if (!$env:PLAYWRIGHT_CHANNEL) { $env:PLAYWRIGHT_CHANNEL = 'msedge' }
if ($Ownership -or $BeforeOwnership -or $Stage51Reports) {
    $env:VITE_WORKSPACE_TIMEZONE = 'Europe/Berlin'
    $reports = Join-Path $PWD '.verification/browser/stage-5.1'
    $env:STAGE3_SCREENSHOTS = Join-Path $reports 'regression-screenshots'
}
if ($Ownership -or $BeforeOwnership) {
    $env:OWNERSHIP_BEFORE = [int]$BeforeOwnership.IsPresent
}
if ($Calendar) {
    $env:VITE_WORKSPACE_TIMEZONE = 'Europe/Berlin'
    $TaskEditing = $true
    $SessionIsolation = $true
    if ($Stage51Reports) {
        $env:STAGE5_SCREENSHOTS = Join-Path $reports 'regression-screenshots'
    } else {
        $env:STAGE3_SCREENSHOTS = (Join-Path $PWD '.verification/browser/stage-5/regression-screenshots')
        $reports = Join-Path $PWD '.verification/browser/stage-5'
    }
} elseif ($TaskEditing) {
    $SessionIsolation = $true
    $env:STAGE3_SCREENSHOTS = (Join-Path $PWD '.verification/browser/stage-4/regression-screenshots')
    $reports = Join-Path $PWD '.verification/browser/stage-4'
} elseif ($SessionIsolation) {
    $env:STAGE3_SCREENSHOTS = (Join-Path $PWD '.verification/browser/stage-3.1/screenshots')
    $reports = Join-Path $PWD '.verification/browser/stage-3.1'
}

function Compose-Run {
    docker compose @c @args
    if ($LASTEXITCODE) { throw "Compose command failed: $($args[0])" }
}
if ($ReportDirectory) {
    $reports = Join-Path $PWD $ReportDirectory
    $env:STAGE3_SCREENSHOTS = Join-Path $reports 'screenshots'
    $env:STAGE5_SCREENSHOTS = $env:STAGE3_SCREENSHOTS
    $env:OWNERSHIP_SCREENSHOTS = $env:STAGE3_SCREENSHOTS
    $env:TASK_EDITOR_SCREENSHOTS = Join-Path $reports 'editor-screenshots'
}
if ($SessionHardening) {
    $c += @('-f', 'tools/verification/compose.browser.yml')
    $env:GOOGLE_CLIENT_ID = 'fixture-client'
    $env:GOOGLE_CLIENT_SECRET = 'fixture-secret'
    $env:STAGE61_BROWSER = '1'
}
try {
    Compose-Run config --quiet
    Compose-Run up --build --wait --wait-timeout 120
    Compose-Run exec -T backend alembic upgrade head
    Compose-Run exec -T db psql -U family_plan -d family_plan_stage3_demo -c 'SELECT 1'
    $env:STAGE3_SESSIONS = [Convert]::ToBase64String([IO.File]::ReadAllBytes((Resolve-Path 'tools/verification/seed-demo.py'))) |
        docker compose @c exec -T -e "FAMILY_PLAN_CALENDAR_DEMO=$([int]$Calendar.IsPresent)" -e "FAMILY_PLAN_OWNERSHIP_DEMO=$([int]($Ownership -or $BeforeOwnership))" backend python -c 'import base64, sys; exec(base64.b64decode(sys.stdin.read()))'
    if ($LASTEXITCODE -or !$env:STAGE3_SESSIONS) { throw 'Demo seeding failed' }
    Push-Location frontend
    try {
        if ($SessionHardening) {
            $env:PLAYWRIGHT_JSON_OUTPUT_FILE = Join-Path $reports 'playwright-session-hardening.json'
            npm.cmd run test:e2e -- --project=desktop --workers=1 --reporter=line,json tests/e2e/session-hardening.spec.ts
            if ($LASTEXITCODE) { throw 'Stage 6.1 browser checks failed' }
            return
        }
        if ($Ownership -or $BeforeOwnership) {
            $phase = if ($BeforeOwnership) { 'before' } else { 'after' }
            $env:PLAYWRIGHT_JSON_OUTPUT_FILE = Join-Path $reports "playwright-ownership-$phase.json"
            npm.cmd run test:e2e -- --project=desktop --workers=1 --reporter=line,json tests/e2e/ownership.spec.ts
            if ($LASTEXITCODE) { throw 'Stage 5.1 browser checks failed' }
            return
        }
        $reporter = @()
        if ($SessionIsolation) {
            $reporter = @('--reporter=line,json')
            $env:PLAYWRIGHT_JSON_OUTPUT_FILE = Join-Path $reports 'playwright-workspace.json'
        }
        npm.cmd run test:e2e -- --project=desktop @reporter tests/e2e/workspace.spec.ts
        if ($LASTEXITCODE) { throw 'Stage 3 browser checks failed' }
        if ($SessionIsolation) {
            $env:PLAYWRIGHT_JSON_OUTPUT_FILE = Join-Path $reports 'playwright-smoke.json'
        }
        npm.cmd run test:e2e -- @reporter tests/e2e/scaffold.spec.ts
        if ($LASTEXITCODE) { throw 'Stage 0 browser checks failed' }
        if ($SessionIsolation) {
            $env:PLAYWRIGHT_JSON_OUTPUT_FILE = Join-Path $reports 'playwright-session-isolation.json'
            npm.cmd run test:e2e -- --project=desktop --workers=1 @reporter tests/e2e/session-isolation.spec.ts
            if ($LASTEXITCODE) { throw 'Stage 3.1 browser checks failed' }
        }
        if ($TaskEditing) {
            $env:PLAYWRIGHT_JSON_OUTPUT_FILE = Join-Path $reports 'playwright-task-editor.json'
            npm.cmd run test:e2e -- --project=desktop --workers=1 @reporter tests/e2e/task-editor.spec.ts
            if ($LASTEXITCODE) { throw 'Stage 4 browser checks failed' }
        }
        if ($Calendar) {
            $env:PLAYWRIGHT_JSON_OUTPUT_FILE = Join-Path $reports 'playwright-calendar.json'
            npm.cmd run test:e2e -- --project=desktop --workers=1 @reporter tests/e2e/calendar.spec.ts
            if ($LASTEXITCODE) { throw 'Stage 5 browser checks failed' }
        }
    } finally {
        Pop-Location
    }
} finally {
    Remove-Item Env:STAGE3_SESSIONS -ErrorAction SilentlyContinue
    if (!$Keep) { Compose-Run down --volumes }
}
