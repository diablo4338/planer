FROM ghcr.io/astral-sh/uv:0.13.10 AS uv
FROM python:3.13.18-slim-bookworm AS base
COPY --from=uv /uv /usr/local/bin/uv
ENV UV_PROJECT_ENVIRONMENT=/opt/venv \
    UV_PYTHON_DOWNLOADS=never \
    PATH="/opt/venv/bin:$PATH" \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1
WORKDIR /app
COPY pyproject.toml uv.lock ./
RUN groupadd --system app && useradd --system --gid app app

FROM base AS development
RUN uv sync --locked && chown app:app /app
COPY app app
COPY alembic.ini .
COPY migrations migrations
COPY tests tests
USER app
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--no-proxy-headers", "--no-access-log", "--reload"]

FROM base AS runtime-dependencies
RUN uv sync --locked --no-dev

FROM golang:1.27.4-alpine AS healthcheck-build
WORKDIR /src
COPY healthcheck/main.go .
RUN CGO_ENABLED=0 GOTOOLCHAIN=local go build -trimpath -ldflags="-s -w" -o /backend-healthcheck main.go

FROM python:3.13.18-slim-bookworm AS runtime
ENV APP_ENV=production \
    PATH="/opt/venv/bin:$PATH" \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1
WORKDIR /app
RUN groupadd --system app && useradd --system --gid app app \
    && python -m pip uninstall --yes pip
COPY --from=runtime-dependencies /opt/venv /opt/venv
COPY --from=healthcheck-build /backend-healthcheck /usr/local/bin/backend-healthcheck
COPY app app
COPY alembic.ini .
COPY migrations migrations
USER app
CMD ["sh", "-c", "python -m app.startup && exec uvicorn app.main:app --host 0.0.0.0 --workers 1 --no-proxy-headers --no-access-log --limit-concurrency 64 --timeout-graceful-shutdown 30"]
