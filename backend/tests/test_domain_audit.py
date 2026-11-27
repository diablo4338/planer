from datetime import UTC, date, datetime, time, timedelta
from typing import cast
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import update
from sqlalchemy.orm import Session, sessionmaker

from app.main import app
from app.models import Task, TaskStatus
from app.task_inputs import TaskCreate, TaskPatch
from app.tasks import (
    InvalidTask,
    TaskNotFound,
    TaskPermissionDenied,
    TaskScope,
    TaskService,
    build_task_tree,
)
from tests.conftest import Actors
from tests.test_permission_audit import snapshot
from tests.test_transaction_audit import committed_graph, seed

pytestmark = pytest.mark.postgres


def test_explicit_parent_and_child_status_changes_never_propagate(
    database: sessionmaker[Session],
    actors: Actors,
) -> None:
    parent, first, second = seed(database, actors.author, (None, 0, 0))
    for task_id, version, target, expected in (
        (
            parent,
            1,
            TaskStatus.DONE,
            (TaskStatus.DONE, TaskStatus.OPEN, TaskStatus.OPEN),
        ),
        (
            first,
            1,
            TaskStatus.DONE,
            (TaskStatus.DONE, TaskStatus.DONE, TaskStatus.OPEN),
        ),
        (
            first,
            2,
            TaskStatus.OPEN,
            (TaskStatus.DONE, TaskStatus.OPEN, TaskStatus.OPEN),
        ),
        (
            second,
            1,
            TaskStatus.IN_PROGRESS,
            (TaskStatus.DONE, TaskStatus.OPEN, TaskStatus.IN_PROGRESS),
        ),
        (
            parent,
            2,
            TaskStatus.OPEN,
            (TaskStatus.OPEN, TaskStatus.OPEN, TaskStatus.IN_PROGRESS),
        ),
    ):
        before = {
            key: snapshot(database, actors.author, key)
            for key in (parent, first, second)
        }
        with database.begin() as session:
            TaskService(session, actors.author).transition(task_id, version, target)
        for key, status in zip((parent, first, second), expected, strict=True):
            after = snapshot(database, actors.author, key)
            assert after[0]["status"] == status
            if key != task_id:
                assert after == before[key]
            else:
                assert after[0]["version"] == version + 1
                assert len(after[1]) == len(before[key][1]) + 1


def test_failed_moves_and_cross_project_moves_keep_committed_graph(
    database: sessionmaker[Session],
    actors: Actors,
) -> None:
    root, child, leaf, other_root = seed(database, actors.author, (None, 0, 1, None))
    graph = committed_graph(database)
    before = snapshot(database, actors.author, root)
    for target, message in (
        (root, "own parent"),
        (child, "descendant"),
        (leaf, "descendant"),
        (uuid4(), "does not exist"),
    ):
        with database.begin() as session:
            with pytest.raises(InvalidTask, match=message):
                TaskService(session, actors.author).update(
                    root, 1, TaskPatch(parent_id=target)
                )
        assert committed_graph(database) == graph
        assert snapshot(database, actors.author, root) == before

    with database.begin() as session:
        TaskService(session, actors.author).update(
            child, 1, TaskPatch(parent_id=other_root)
        )
    assert committed_graph(database) == graph | {child: other_root}
    with database.begin() as session:
        service = TaskService(session, actors.author)
        assert service.ancestors(leaf) == [other_root, child]
        service.update(child, 2, TaskPatch(parent_id=None))
    assert committed_graph(database) == graph | {child: None}


def test_deep_moves_check_entire_ancestor_path(
    database: sessionmaker[Session],
    actors: Actors,
) -> None:
    ids = seed(database, actors.author, (None, *range(79), None))
    top, bottom, target = ids[0], ids[-2], ids[-1]
    before = committed_graph(database)
    with database.begin() as session:
        service = TaskService(session, actors.author)
        with pytest.raises(InvalidTask, match="descendant"):
            service.update(top, 1, TaskPatch(parent_id=bottom))
        service.update(ids[40], 1, TaskPatch(parent_id=target))
    assert committed_graph(database) == before | {ids[40]: target}
    with database.begin() as session:
        assert TaskService(session, actors.author).ancestors(bottom) == [
            target,
            *ids[40:-2],
        ]


def test_scopes_and_calendar_follow_reassignment_without_cached_task_state(
    database: sessionmaker[Session],
    actors: Actors,
) -> None:
    day = date(2026, 11, 26)
    with database.begin() as session:
        author = TaskService(session, actors.author)
        tasks: list[UUID] = []
        for status in (TaskStatus.OPEN, TaskStatus.IN_PROGRESS, TaskStatus.DONE):
            task = author.create(
                TaskCreate(id=uuid4(), title=status.value, event_date=day)
            )
            if status != TaskStatus.OPEN:
                author.transition(task.id, task.version, status)
            tasks.append(task.id)

    start, end = day, day + timedelta(days=1)
    with database.begin() as reader:
        mine = TaskService(reader, actors.assignee)
        assert mine.list_tasks(TaskScope.MY) == []
        assert build_task_tree(mine.list_tasks(TaskScope.MY)) == []
        assert mine.events(TaskScope.MY, start, end) == []
        cached = {node.task.id: node.task for node in mine.list_tasks(TaskScope.ALL)}
        assert all(task.assignee_id is None for task in cached.values())

        with database.begin() as writer:
            author = TaskService(writer, actors.author)
            for task_id in tasks:
                task = author.get(task_id)
                author.update(
                    task_id, task.version, TaskPatch(assignee_id=actors.assignee)
                )

        assert [
            (node.task.id, node.task.assignee_id)
            for node in mine.list_tasks(TaskScope.MY)
        ] == [(task_id, actors.assignee) for task_id in tasks]
        events = mine.events(TaskScope.MY, start, end)
        assert {task.id for task in events} == set(tasks)
        assert {task.status for task in events} == {
            TaskStatus.OPEN,
            TaskStatus.IN_PROGRESS,
            TaskStatus.DONE,
        }
        assert all(task.assignee_id == actors.assignee for task in events)
        assert [node.task.id for node in mine.list_tasks(TaskScope.MY)] == tasks
        own = TaskService(reader, actors.author)
        assert own.list_tasks(TaskScope.MY) == []
        assert own.events(TaskScope.MY, start, end) == []

        with database.begin() as writer:
            assignee = TaskService(writer, actors.assignee)
            task = assignee.get(tasks[0])
            assignee.update(task.id, task.version, TaskPatch(assignee_id=None))
        assert [
            (task.id, task.assignee_id) for task in own.events(TaskScope.MY, start, end)
        ] == [(tasks[0], None)]
        assert [
            (node.task.id, node.task.assignee_id)
            for node in mine.list_tasks(TaskScope.ALL)
        ] == [
            (tasks[0], None),
            (tasks[1], actors.assignee),
            (tasks[2], actors.assignee),
        ]
        assert [node.task.id for node in mine.list_tasks(TaskScope.MY)] == tasks[1:]
        assert [node.task.id for node in own.list_tasks(TaskScope.MY)] == tasks[:1]


def test_uuid_tiebreaks_and_calendar_order_are_deterministic(
    database: sessionmaker[Session],
    actors: Actors,
) -> None:
    day = date(2026, 1, 1)
    low, high, early, later, all_day = [UUID(int=i) for i in range(1, 6)]
    with database.begin() as session:
        service = TaskService(session, actors.author)
        for key, title, at in (
            (high, "Same title", time(12)),
            (later, "Late", time(17)),
            (low, "Same title", time(12)),
            (early, "Early", time(8)),
            (all_day, "Z all day", None),
        ):
            service.create(
                TaskCreate(id=key, title=title, event_date=day, event_time=at)
            )
        session.connection().execute(
            update(Task).values(created_at=datetime(2026, 1, 1, tzinfo=UTC))
        )
        assert [node.task.id for node in service.list_tasks(TaskScope.ALL)] == [
            low,
            high,
            early,
            later,
            all_day,
        ]
        expected = [all_day, early, low, high, later]
        for scope in (TaskScope.ALL, TaskScope.MY):
            assert [
                task.id
                for task in service.events(scope, day, day + timedelta(days=366))
            ] == expected
        with pytest.raises(InvalidTask):
            service.events(TaskScope.MY, day, day - timedelta(days=1))


def test_invalid_scope_missing_task_and_null_title_fail_closed(
    database: sessionmaker[Session],
    actors: Actors,
) -> None:
    [task_id] = seed(database, actors.author, (None,))
    before = snapshot(database, actors.author, task_id)
    with database.begin() as session:
        service = TaskService(session, actors.author)
        with pytest.raises(TaskNotFound):
            service.get(uuid4())
        with pytest.raises(TaskNotFound):
            service.update(uuid4(), 1, TaskPatch(title="Missing"))
        with pytest.raises(InvalidTask, match="Title cannot be cleared"):
            service.update(task_id, 1, TaskPatch(title=None))
        invalid_scope = cast(TaskScope, "wrong")
        with pytest.raises(InvalidTask, match="Unknown task scope"):
            service.list_tasks(invalid_scope)
        day = date(2026, 1, 1)
        with pytest.raises(InvalidTask, match="Unknown task scope"):
            service.events(invalid_scope, day, day + timedelta(days=1))
        with pytest.raises(TaskPermissionDenied):
            TaskService(session, uuid4()).create(
                TaskCreate(id=uuid4(), title="Unknown actor")
            )
    assert snapshot(database, actors.author, task_id) == before


def test_health_succeeds_and_task_deletion_has_no_application_route(
    database: sessionmaker[Session],
    actors: Actors,
) -> None:
    [task_id] = seed(database, actors.author, (None,))
    with TestClient(app) as client:
        response = client.get("/api/health")
        assert response.status_code == 200 and response.json() == {"status": "ok"}
        assert response.headers["cache-control"] == "no-store"
        assert client.delete(f"/api/tasks/{task_id}").status_code == 404
    assert not hasattr(TaskService, "delete")
    assert committed_graph(database) == {task_id: None}
