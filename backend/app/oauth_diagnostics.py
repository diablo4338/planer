import logging
from collections.abc import Iterator
from contextlib import contextmanager

from sqlalchemy.exc import SQLAlchemyError

logger = logging.getLogger("uvicorn.error")


def oauth_failure(
    stage: str,
    reason: str,
    exception: Exception | None = None,
    status: int | None = None,
) -> None:
    logger.warning(
        "oauth_callback_failed stage=%s internal_code=%s "
        "exception_type=%s provider_status=%s",
        stage,
        reason,
        type(exception).__name__ if exception is not None else "-",
        status if status is not None else "-",
    )


@contextmanager
def database_stage(stage: str) -> Iterator[None]:
    try:
        yield
    except SQLAlchemyError as exc:
        oauth_failure(stage, "database_error", exc)
        raise
