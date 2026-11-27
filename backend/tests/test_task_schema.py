from collections.abc import Mapping
from datetime import time
from uuid import uuid4

import pytest
from sqlalchemy import inspect, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, sessionmaker

from app.models import Task, TaskStatusHistory, User
from app.task_inputs import TaskCreate
from app.tasks import TaskService
from tests.conftest import Actors

pytestmark = pytest.mark.postgres


def test_initial_schema_creates_indexes_and_restrictive_foreign_keys(
    database: sessionmaker[Session],
) -> None:
    with database.begin() as session:
        schema = inspect(session.connection())
        assert set(schema.get_table_names()) == {
            "alembic_version",
            "users",
            "tasks",
            "task_status_history",
        }
        indexes = {
            tuple(index["column_names"]) for index in schema.get_indexes("tasks")
        }
        assert {
            ("parent_id",),
            ("author_id",),
            ("assignee_id",),
            ("event_date",),
        } <= indexes
        history_indexes = {
            tuple(index["column_names"])
            for index in schema.get_indexes("task_status_history")
        }
        assert {("actor_id",), ("task_id", "created_at", "id")} <= history_indexes
        for table, expected_count in (("tasks", 3), ("task_status_history", 2)):
            keys = schema.get_foreign_keys(table)
            assert len(keys) == expected_count
            assert all(key["options"]["ondelete"] == "RESTRICT" for key in keys)
        assert any(
            constraint["column_names"] == ["google_sub"]
            for constraint in schema.get_unique_constraints("users")
        )


@pytest.mark.parametrize(
    "changes",
    [
        {"version": 0},
        {"title": "   "},
        {"title": "\t\n"},
        {"event_time": time(12)},
        {"event_description": "Requires a date"},
        {"parent_id": uuid4()},
        {"assignee_id": uuid4()},
        {"author_id": uuid4()},
    ],
)
def test_database_rejects_invalid_task_values(
    database: sessionmaker[Session], actors: Actors, changes: Mapping[str, object]
) -> None:
    with database.begin() as session:
        task = TaskService(session, actors.author).create(
            TaskCreate(id=uuid4(), title="Task")
        )
        with pytest.raises(IntegrityError), session.begin_nested():
            session.connection().execute(
                update(Task).where(Task.id == task.id).values(**changes)
            )
        with pytest.raises(IntegrityError), session.begin_nested():
            session.connection().execute(
                update(Task).where(Task.id == task.id).values(parent_id=task.id)
            )


def test_database_rejects_invalid_history_and_duplicate_google_identity(
    database: sessionmaker[Session], actors: Actors
) -> None:
    with database.begin() as session:
        task = TaskService(session, actors.author).create(
            TaskCreate(id=uuid4(), title="Task")
        )
        with pytest.raises(IntegrityError), session.begin_nested():
            session.add(
                TaskStatusHistory(
                    task_id=task.id,
                    actor_id=actors.author,
                    old_status=task.status,
                    new_status=task.status,
                )
            )
            session.flush()
        author = session.get_one(User, actors.author)
        with pytest.raises(IntegrityError), session.begin_nested():
            session.add(
                User(
                    google_sub=author.google_sub,
                    email="other@example.test",
                    name="Other",
                )
            )
            session.flush()
