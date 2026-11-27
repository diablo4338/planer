import os
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from uuid import UUID, uuid4

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.schema import CreateSchema, DropSchema

from app.database import database_url
from app.models import User

TEST_DATABASE = "family_plan_stage1_test"


def migrated_database(revision: str) -> Iterator[sessionmaker[Session]]:
    if os.environ.get("POSTGRES_DB") not in {TEST_DATABASE, "family_plan_stage2_test"}:
        pytest.fail(
            "PostgreSQL integration tests require a dedicated Family Plan test database"
        )

    url = database_url()
    schema = f"test_{uuid4().hex}"
    admin = create_engine(url)
    try:
        with admin.begin() as connection:
            connection.execute(CreateSchema(schema))
        engine = create_engine(
            url,
            connect_args={
                "connect_timeout": 5,
                "options": (
                    f"-c search_path={schema} -c timezone=UTC "
                    "-c statement_timeout=10000"
                ),
            },
        )
        try:
            config = Config(Path(__file__).resolve().parents[1] / "alembic.ini")
            with engine.begin() as connection:
                config.attributes["connection"] = connection
                command.upgrade(config, revision)
            yield sessionmaker(engine, expire_on_commit=False)
        finally:
            engine.dispose()
            with admin.begin() as connection:
                connection.execute(DropSchema(schema, cascade=True))
    finally:
        admin.dispose()


@pytest.fixture
def database() -> Iterator[sessionmaker[Session]]:
    yield from migrated_database("0001_task_domain")


@pytest.fixture
def auth_database() -> Iterator[sessionmaker[Session]]:
    yield from migrated_database("head")


@dataclass(frozen=True)
class Actors:
    author: UUID
    assignee: UUID
    outsider: UUID


@pytest.fixture
def actors(database: sessionmaker[Session]) -> Actors:
    users = [
        User(google_sub=f"test-{name}", email=f"{name}@example.test", name=name)
        for name in ("author", "assignee", "outsider")
    ]
    with database.begin() as session:
        session.add_all(users)
        session.flush()
        return Actors(users[0].id, users[1].id, users[2].id)
