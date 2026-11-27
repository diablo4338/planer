import logging
from collections.abc import Awaitable, Callable

from fastapi import FastAPI, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel
from sqlalchemy.exc import DBAPIError
from starlette.exceptions import HTTPException

from app.assignment_service import IneligibleAssignee
from app.tasks import (
    InvalidTask,
    TaskConflict,
    TaskError,
    TaskNotFound,
    TaskPermissionDenied,
)

logger = logging.getLogger(__name__)


class ErrorDetail(BaseModel):
    code: str
    message: str


class ErrorResponse(BaseModel):
    error: ErrorDetail


class APIError(Exception):
    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(code)
        self.status = status
        self.code = code
        self.message = message


ERROR_DESCRIPTIONS = {
    400: "Login attempt rejected",
    401: "Authentication required",
    403: "Permission denied or CSRF rejected",
    404: "Resource not found",
    409: "Concurrent write or conflicting identifier",
    422: "Invalid request or domain operation",
    429: "Login rate limit reached",
    500: "Unexpected server error",
    503: "Google sign-in unavailable",
}


def errors(*statuses: int) -> dict[int | str, dict[str, object]]:
    return {
        status: {"model": ErrorResponse, "description": ERROR_DESCRIPTIONS[status]}
        for status in (*statuses, 500)
    }


def response(status: int, code: str, message: str) -> JSONResponse:
    return JSONResponse(
        {"error": {"code": code, "message": message}},
        status_code=status,
        headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"},
    )


def install_error_handlers(app: FastAPI) -> None:
    @app.exception_handler(APIError)
    async def api_error(_request: Request, exc: APIError) -> JSONResponse:
        return response(exc.status, exc.code, exc.message)

    @app.exception_handler(RequestValidationError)
    async def invalid_input(
        _request: Request, _exc: RequestValidationError
    ) -> JSONResponse:
        return response(422, "invalid_request", "Check the request fields and values.")

    @app.exception_handler(TaskError)
    async def task_error(_request: Request, exc: TaskError) -> JSONResponse:
        if isinstance(exc, TaskPermissionDenied):
            return response(
                403, "task_forbidden", "You cannot perform this task operation."
            )
        if isinstance(exc, TaskNotFound):
            return response(404, "task_not_found", "Task does not exist.")
        if isinstance(exc, TaskConflict):
            return response(409, "task_conflict", str(exc))
        if isinstance(exc, IneligibleAssignee):
            return response(422, "assignee_ineligible", str(exc))
        if isinstance(exc, InvalidTask):
            return response(422, "invalid_task", str(exc))
        return response(500, "internal_error", "Unexpected server error.")

    @app.exception_handler(HTTPException)
    async def http_error(request: Request, exc: HTTPException) -> JSONResponse:
        if (
            exc.status_code == 405
            and request.method == "DELETE"
            and request.url.path.startswith("/api/tasks/")
        ):
            return response(404, "not_found", "The requested operation is unavailable.")
        result = response(
            exc.status_code,
            {404: "not_found", 405: "method_not_allowed"}.get(
                exc.status_code, "http_error"
            ),
            "The requested operation is unavailable.",
        )
        if exc.headers:
            result.headers.update(exc.headers)
        return result

    @app.exception_handler(DBAPIError)
    async def database_error(_request: Request, exc: DBAPIError) -> JSONResponse:
        if getattr(exc.orig, "sqlstate", None) in {"40001", "40P01"}:
            return response(409, "transaction_conflict", "Retry the operation.")
        logger.error("Database request failed")
        return response(500, "internal_error", "Unexpected server error.")

    @app.middleware("http")
    async def unexpected_error(
        request: Request, call_next: Callable[[Request], Awaitable[Response]]
    ) -> Response:
        try:
            result = await call_next(request)
            if request.url.path.startswith("/api/"):
                result.headers["Cache-Control"] = "no-store"
            return result
        except Exception:
            # Exception text can include SQL parameters or provider credentials.
            logger.error("Unhandled request failure")
            return response(500, "internal_error", "Unexpected server error.")
