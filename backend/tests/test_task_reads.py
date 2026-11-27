from datetime import date, time, timedelta
from uuid import UUID, uuid4

import pytest
from sqlalchemy import insert, text
from sqlalchemy.orm import Session, sessionmaker

from app.models import Task, TaskStatus
from app.task_inputs import TaskCreate, TaskPatch
from app.tasks import InvalidTask, TaskScope, TaskService, build_task_tree
from tests.conftest import Actors

pytestmark = pytest.mark.postgres


def test_scopes_preserve_only_required_ancestors(
    database: sessionmaker[Session], actors: Actors
) -> None:
    with database.begin() as session:
        author = TaskService(session, actors.author)
        root = author.create(TaskCreate(id=uuid4(), title="Context root"))
        branch = author.create(
            TaskCreate(id=uuid4(), title="Context branch", parent_id=root.id)
        )
        assigned = author.create(
            TaskCreate(
                id=uuid4(),
                title="Assigned",
                parent_id=branch.id,
                assignee_id=actors.assignee,
            )
        )
        excluded = author.create(
            TaskCreate(id=uuid4(), title="Excluded sibling", parent_id=branch.id)
        )
        mine = TaskService(session, actors.assignee)
        own = mine.create(
            TaskCreate(id=uuid4(), title="Unassigned and authored", parent_id=branch.id)
        )
        delegated = mine.create(
            TaskCreate(id=uuid4(), title="Delegated", assignee_id=actors.outsider)
        )
        flat = mine.list_tasks(TaskScope.MY)
        assert [(node.task.id, node.matches_scope) for node in flat] == [
            (root.id, False),
            (branch.id, False),
            (assigned.id, True),
            (own.id, True),
        ]
        tree = build_task_tree(flat)
        assert [node.task.id for node in tree] == [root.id]
        assert not tree[0].matches_scope
        assert [node.task.id for node in tree[0].children[0].children] == [
            assigned.id,
            own.id,
        ]
        assert all(not node.children for node in flat)
        all_tasks = mine.list_tasks(TaskScope.ALL)
        assert {node.task.id for node in all_tasks} == {
            root.id,
            branch.id,
            assigned.id,
            excluded.id,
            own.id,
            delegated.id,
        }
        assert all(node.matches_scope for node in all_tasks)
        assert [
            node.task.id
            for node in author.list_tasks(TaskScope.MY)
            if node.matches_scope
        ] == [
            root.id,
            branch.id,
            excluded.id,
        ]


def test_deep_tree_and_ancestor_resolution(
    database: sessionmaker[Session], actors: Actors
) -> None:
    ids = [uuid4() for _ in range(1100)]
    with database.begin() as session:
        # Seed a long chain in bulk so the test spends its time on traversal.
        rows: list[dict[str, UUID | str | None]] = [
            {
                "id": task_id,
                "parent_id": ids[index - 1] if index else None,
                "author_id": actors.author,
                "title": "Task",
                "create_fingerprint": "0" * 64,
                "assignee_id": actors.assignee if index == len(ids) - 1 else None,
            }
            for index, task_id in enumerate(ids)
        ]
        session.execute(insert(Task), rows)
        service = TaskService(session, actors.assignee)
        assert service.ancestors(ids[-1]) == ids[:-1]
        [node] = build_task_tree(service.list_tasks(TaskScope.MY))
        for expected_id in ids[:-1]:
            assert node.task.id == expected_id
            assert not node.matches_scope
            [node] = node.children
        assert node.task.id == ids[-1]
        assert node.matches_scope
        assert node.children == []


def test_calendar_scope_range_order_and_date_storage(
    database: sessionmaker[Session], actors: Actors
) -> None:
    start, end = date(2026, 10, 25), date(2026, 10, 27)
    with database.begin() as session:
        author = TaskService(session, actors.author)
        root = author.create(TaskCreate(id=uuid4(), title="Context", event_date=start))
        same_day = author.create(
            TaskCreate(
                id=uuid4(),
                title="Assigned time",
                parent_id=root.id,
                assignee_id=actors.assignee,
                event_date=start,
                event_time=time(2, 30),
            )
        )
        service = TaskService(session, actors.assignee)
        all_day = service.create(
            TaskCreate(id=uuid4(), title="All day", event_date=start)
        )
        all_day_earlier = service.create(
            TaskCreate(id=uuid4(), title="A day", event_date=start)
        )
        service.transition(all_day.id, 1, TaskStatus.DONE)
        next_day = service.create(
            TaskCreate(
                id=uuid4(), title="Next day", event_date=start + timedelta(days=1)
            )
        )
        service.create(TaskCreate(id=uuid4(), title="End excluded", event_date=end))
        service.create(
            TaskCreate(
                id=uuid4(), title="Before range", event_date=start - timedelta(days=1)
            )
        )
        service.create(TaskCreate(id=uuid4(), title="No date"))
        assert [task.id for task in service.events(TaskScope.MY, start, end)] == [
            all_day_earlier.id,
            all_day.id,
            same_day.id,
            next_day.id,
        ]
        session.execute(text("SET LOCAL TIME ZONE 'America/Los_Angeles'"))
        events = service.events(TaskScope.ALL, start, end)
        assert [task.id for task in events] == [
            all_day_earlier.id,
            all_day.id,
            root.id,
            same_day.id,
            next_day.id,
        ]
        assert events[1].status == TaskStatus.DONE
        assert events[1].event_date == start and events[1].event_time is None
        assert events[3].event_time == time(2, 30)
        with pytest.raises(InvalidTask):
            service.events(TaskScope.ALL, start, start)
        with pytest.raises(InvalidTask):
            service.events(TaskScope.ALL, start, start + timedelta(days=367))


def test_event_field_validation_and_clearing(
    database: sessionmaker[Session], actors: Actors
) -> None:
    with database.begin() as session:
        service = TaskService(session, actors.author)
        with pytest.raises(InvalidTask):
            service.create(
                TaskCreate(id=uuid4(), title="Time only", event_time=time(12))
            )
        with pytest.raises(InvalidTask):
            service.create(
                TaskCreate(
                    id=uuid4(), title="Description only", event_description="Call"
                )
            )
        task = service.create(
            TaskCreate(
                id=uuid4(),
                title="Event",
                event_date=date(2026, 11, 26),
                event_time=time(12),
                event_description="Call",
            )
        )
        service.update(task.id, 1, TaskPatch(event_time=None))
        assert task.event_time is None and task.event_description == "Call"
        with pytest.raises(InvalidTask):
            service.update(task.id, 2, TaskPatch(event_date=None, event_time=time(12)))
        cleared = service.update(task.id, 2, TaskPatch(event_date=None))
        assert (cleared.event_date, cleared.event_time, cleared.event_description) == (
            None,
            None,
            None,
        )
        with pytest.raises(InvalidTask):
            service.update(task.id, 3, TaskPatch(event_description="No date"))
        assert service.get(task.id).version == 3
