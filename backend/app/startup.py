import logging
from pathlib import Path

from alembic import command
from alembic.config import Config
from alembic.util.exc import CommandError
from sqlalchemy import create_engine, func, select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.pool import NullPool

from app.auth_config import AuthConfig
from app.database import database_url

MIGRATION_LOCK_KEY = 0x46414D4D494752


def main() -> int:
    logging.basicConfig(level=logging.INFO)
    logger = logging.getLogger(__name__)
    try:
        AuthConfig.from_env()
        engine = create_engine(
            database_url(),
            poolclass=NullPool,
            hide_parameters=True,
            connect_args={
                "connect_timeout": 3,
                "options": "-c timezone=UTC -c lock_timeout=10000 "
                "-c transaction_timeout=60000",
            },
        )
        try:
            config = Config(Path(__file__).resolve().parents[1] / "alembic.ini")
            with engine.begin() as connection:
                connection.execute(
                    select(func.pg_advisory_xact_lock(MIGRATION_LOCK_KEY))
                )
                config.attributes["connection"] = connection
                command.upgrade(config, "head")
        finally:
            engine.dispose()
    except (SQLAlchemyError, CommandError, KeyError, ValueError):
        logger.error(
            "Production startup failed. Check environment settings, database "
            "connectivity and privileges, migration revision, and database locks."
        )
        return 1
    logger.info("Database migrations are at the application revision.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
