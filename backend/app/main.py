import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Literal

from fastapi import FastAPI, Request, Response
from sqlalchemy import create_engine, text
from sqlalchemy.engine import Engine
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import sessionmaker

from app.api_errors import install_error_handlers
from app.auth_config import AuthConfig
from app.auth_routes import OAuthThrottle
from app.auth_routes import router as auth_router
from app.database import database_url
from app.google_oidc import GoogleProvider
from app.task_routes import router as task_router


@asynccontextmanager
async def lifespan(application: FastAPI) -> AsyncIterator[None]:
    config = AuthConfig.from_env()
    engine = create_engine(
        database_url(),
        isolation_level="READ COMMITTED",
        hide_parameters=True,
        pool_timeout=5,
        connect_args={
            "connect_timeout": 3,
            "options": "-c timezone=UTC -c statement_timeout=5000",
        },
    )
    application.state.engine = engine
    application.state.database = sessionmaker(engine)
    application.state.auth_config = config
    application.state.google = GoogleProvider(config)
    application.state.oauth_throttle = OAuthThrottle()
    try:
        yield
    finally:
        engine.dispose()


app = FastAPI(
    title="Family Plan",
    lifespan=lifespan,
    openapi_url="/api/openapi.json" if os.getenv("ENABLE_OPENAPI") == "1" else None,
    docs_url=None,
    redoc_url=None,
)


install_error_handlers(app)
app.include_router(auth_router)
app.include_router(task_router)


@app.get(
    "/api/health",
    operation_id="getHealth",
    tags=["health"],
    responses={503: {"description": "Database unavailable"}},
)
def health(
    request: Request, response: Response
) -> dict[str, Literal["ok", "unavailable"]]:
    response.headers["Cache-Control"] = "no-store"
    engine: Engine = request.app.state.engine
    try:
        with engine.connect() as connection:
            connection.execute(text("SELECT 1")).scalar_one()
    except SQLAlchemyError:
        response.status_code = 503
        return {"status": "unavailable"}
    return {"status": "ok"}
