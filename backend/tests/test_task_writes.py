from datetime import date, time
from uuid import UUID, uuid4

import pytest
from sqlalchemy import func, select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, sessionmaker

from app.models import Task, TaskStatus, TaskStatusHistory
from app.task_inputs import TaskCreate, TaskPatch
from app.tasks import (
    CONTENT_FIELDS,
    InvalidTask,
    TaskConflict,
    TaskNotFound,
    TaskPermissionDenied,
    TaskScope,
    TaskService,
    task_permissions,
)
from tests.conftest import Actors

pytestmark = pytest.mark.postgres


def test_create_nested_tasks_and_reparent(
    database: sessionmaker[Session], actors: Actors
) -> None:
    with database.begin() as session:
        service = TaskService(session, actors.author)
        root = service.create(TaskCreate(id=uuid4(), title="  Project  "))
        child = service.create(TaskCreate(id=uuid4(), title="Child", parent_id=root.id))
        leaf = service.create(TaskCreate(id=uuid4(), title="Leaf", parent_id=child.id))
        assert root.title == "Project"
        assert (root.parent_id, root.assignee_id, root.description) == (
            None,
            None,
            None,
        )
        assert root.author_id == actors.author
        assert root.status == TaskStatus.OPEN
        assert root.created_at.utcoffset() is not None
        assert service.ancestors(leaf.id) == [root.id, child.id]
        assert service.ancestors(root.id) == []
        created = leaf.created_at
        modified = leaf.updated_at
        service.update(leaf.id, 1, TaskPatch(parent_id=root.id))
        assert service.ancestors(leaf.id) == [root.id]
        service.update(leaf.id, 2, TaskPatch(parent_id=None))
        assert service.ancestors(leaf.id) == []
        assert leaf.version == 3
        assert leaf.updated_at > modified
        assert leaf.created_at == created


def test_invalid_references_and_cycles(
    database: sessionmaker[Session], actors: Actors
) -> None:
    with database.begin() as session:
        service = TaskService(session, actors.author)
        root, child, leaf = [uuid4() for _ in range(3)]
        for task_id, parent_id in [(root, None), (child, root), (leaf, child)]:
            service.create(TaskCreate(id=task_id, title="Task", parent_id=parent_id))

        with pytest.raises(InvalidTask, match="own parent"):
            service.create(
                TaskCreate(id=(task_id := uuid4()), title="Self", parent_id=task_id)
            )
        for patch in (
            TaskPatch(parent_id=root),
            TaskPatch(parent_id=leaf),
            TaskPatch(parent_id=uuid4()),
            TaskPatch(assignee_id=uuid4()),
        ):
            with pytest.raises(InvalidTask):
                service.update(root, 1, patch)
        for data in (
            TaskCreate(id=uuid4(), title="Unknown parent", parent_id=uuid4()),
            TaskCreate(id=uuid4(), title="Unknown assignee", assignee_id=uuid4()),
        ):
            with pytest.raises(InvalidTask):
                service.create(data)
        assert service.get(root).version == 1
        with pytest.raises(TaskNotFound):
            service.ancestors(uuid4())
        with pytest.raises(TaskPermissionDenied):
            TaskService(session, uuid4()).list_tasks(TaskScope.ALL)


@pytest.mark.parametrize(
    ("assigned", "role", "can_edit", "can_assign"),
    [
        (False, "author", True, True),
        (False, "assignee", False, False),
        (False, "outsider", False, False),
        (True, "author", False, True),
        (True, "assignee", True, True),
        (True, "outsider", False, False),
    ],
)
def test_permission_matrix(
    database: sessionmaker[Session],
    actors: Actors,
    assigned: bool,
    role: str,
    can_edit: bool,
    can_assign: bool,
) -> None:
    with database.begin() as session:
        task = TaskService(session, actors.author).create(
            TaskCreate(
                id=uuid4(),
                title="Task",
                assignee_id=actors.assignee if assigned else None,
            )
        )
        actor_id: UUID = getattr(actors, role)
        service = TaskService(session, actor_id)
        assert service.get(task.id).id == task.id
        permissions = task_permissions(task, actor_id)
        expected_fields = CONTENT_FIELDS if can_edit else frozenset()
        if can_assign:
            expected_fields |= {"assignee_id"}
        assert permissions.editable_fields == expected_fields
        assert permissions.can_assign == can_assign
        assert permissions.allowed_transitions == (
            (TaskStatus.IN_PROGRESS, TaskStatus.DONE) if can_edit else ()
        )

        if can_edit:
            assert (
                service.update(task.id, task.version, TaskPatch(title="Edited")).title
                == "Edited"
            )
            service.transition(task.id, task.version, TaskStatus.DONE)
        else:
            for patch in (
                TaskPatch(title="Blocked"),
                TaskPatch(description="Blocked"),
                TaskPatch(parent_id=None),
                TaskPatch(event_date=date(2026, 11, 26)),
                TaskPatch(event_time=time(12)),
                TaskPatch(event_description="Blocked"),
            ):
                with pytest.raises(TaskPermissionDenied):
                    service.update(task.id, task.version, patch)
            with pytest.raises(TaskPermissionDenied):
                service.transition(task.id, task.version, TaskStatus.DONE)

        patch = TaskPatch(assignee_id=actors.outsider)
        if can_assign:
            assert (
                service.update(task.id, task.version, patch).assignee_id
                == actors.outsider
            )
        else:
            with pytest.raises(TaskPermissionDenied):
                service.update(task.id, task.version, patch)


def test_reassignment_uses_original_permissions(
    database: sessionmaker[Session], actors: Actors
) -> None:
    with database.begin() as session:
        author = TaskService(session, actors.author)
        task = author.create(
            TaskCreate(id=uuid4(), title="Task", assignee_id=actors.assignee)
        )
        with pytest.raises(TaskPermissionDenied):
            author.update(
                task.id, 1, TaskPatch(assignee_id=actors.author, title="Bypass")
            )
        with pytest.raises(TaskPermissionDenied):
            author.update(task.id, 1, TaskPatch(assignee_id=None, description="Bypass"))
        assert (task.version, task.title, task.assignee_id) == (
            1,
            "Task",
            actors.assignee,
        )
        assignee = TaskService(session, actors.assignee)
        assignee.update(task.id, 1, TaskPatch(assignee_id=None, description="Handoff"))
        with pytest.raises(TaskPermissionDenied):
            assignee.update(task.id, 2, TaskPatch(title="Former owner"))
        assert author.update(task.id, 2, TaskPatch(title="Current owner")).version == 3
        assert task.description == "Handoff"
        assert task.author_id == actors.author


def test_all_status_transitions_and_history(
    database: sessionmaker[Session], actors: Actors
) -> None:
    with database.begin() as session:
        service = TaskService(session, actors.author)
        root = service.create(TaskCreate(id=uuid4(), title="Root"))
        child = service.create(TaskCreate(id=uuid4(), title="Child", parent_id=root.id))
        transitions = (
            TaskStatus.IN_PROGRESS,
            TaskStatus.DONE,
            TaskStatus.OPEN,
            TaskStatus.DONE,
            TaskStatus.IN_PROGRESS,
            TaskStatus.OPEN,
        )
        for version, target in enumerate(transitions, start=1):
            assert service.transition(child.id, version, target).version == version + 1
        with pytest.raises(InvalidTask, match="different"):
            service.transition(child.id, 7, TaskStatus.OPEN)
        root_id, child_id = root.id, child.id

    with database.begin() as session:
        service = TaskService(session, actors.outsider)
        entries = service.history(child_id)
        assert [(entry.old_status, entry.new_status) for entry in entries] == list(
            zip((TaskStatus.OPEN, *transitions[:-1]), transitions, strict=True)
        )
        assert all(
            entry.actor_id == actors.author and entry.created_at.utcoffset() is not None
            for entry in entries
        )
        assert service.get(root_id).status == TaskStatus.OPEN
        assert service.get(root_id).version == 1
        assert service.history(root_id) == []


def test_history_constraint_failure_rolls_back_status(
    database: sessionmaker[Session], actors: Actors
) -> None:
    task_id = uuid4()
    with database.begin() as session:
        TaskService(session, actors.author).create(TaskCreate(id=task_id, title="Task"))
        session.execute(text("ALTER TABLE task_status_history ADD CHECK (false)"))

    with pytest.raises(IntegrityError), database.begin() as session:
        TaskService(session, actors.author).transition(task_id, 1, TaskStatus.DONE)

    with database.begin() as session:
        service = TaskService(session, actors.author)
        assert service.get(task_id).status == TaskStatus.OPEN
        assert service.get(task_id).version == 1
        assert service.history(task_id) == []


def test_stale_updates_and_duplicate_creation(
    database: sessionmaker[Session], actors: Actors
) -> None:
    task_id = uuid4()
    original = TaskCreate(id=task_id, title=" Task ")
    with database.begin() as session:
        TaskService(session, actors.author).create(original)

    with database.begin() as session:
        service = TaskService(session, actors.author)
        assert service.update(task_id, 1, TaskPatch(title="Edited")).version == 2

    with database.begin() as session:
        service = TaskService(session, actors.author)
        replay = service.create(TaskCreate(id=task_id, title="Task", assignee_id=None))
        assert (replay.title, replay.version) == ("Edited", 2)
        assert session.scalar(select(func.count()).select_from(Task)) == 1
        with pytest.raises(TaskConflict):
            service.create(TaskCreate(id=task_id, title="Edited"))
        with pytest.raises(TaskConflict):
            TaskService(session, actors.assignee).create(original)
        with pytest.raises(TaskConflict):
            service.update(task_id, 1, TaskPatch(title="Stale"))
        with pytest.raises(TaskConflict):
            service.transition(task_id, 1, TaskStatus.DONE)
        with pytest.raises(InvalidTask):
            service.update(task_id, 2, TaskPatch())
        assert service.update(task_id, 2, TaskPatch(title="Edited")).version == 3
        assert session.scalar(select(func.count()).select_from(TaskStatusHistory)) == 0
