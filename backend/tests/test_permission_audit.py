from datetime import date, time
from uuid import UUID, uuid4

import pytest
from pydantic import ValidationError
from sqlalchemy.orm import Session, sessionmaker

from app.models import Task, TaskStatus
from app.task_inputs import TaskCreate, TaskPatch
from app.tasks import InvalidTask, TaskPermissionDenied, TaskService, task_permissions
from tests.conftest import Actors

pytestmark = pytest.mark.postgres

# Expected permissions come from the specification, not task_permissions().
ROLES = (
    ("unassigned-author", True, True),
    ("self-assigned-author", True, True),
    ("assigned-author", False, True),
    ("current-assignee", True, True),
    ("unrelated", False, False),
    ("previous-assignee", False, False),
)
CONTENT = {
    "title",
    "description",
    "parent_id",
    "event_date",
    "event_time",
    "event_description",
}
STATUSES = (TaskStatus.OPEN, TaskStatus.IN_PROGRESS, TaskStatus.DONE)
DAY = date(2026, 11, 26)


def seed_role(
    database: sessionmaker[Session],
    actors: Actors,
    role: str,
    source: TaskStatus = TaskStatus.OPEN,
) -> tuple[UUID, UUID, UUID]:
    with database.begin() as session:
        author = TaskService(session, actors.author)
        parent = author.create(TaskCreate(id=uuid4(), title="Parent"))
        initial_assignee = {
            "unassigned-author": None,
            "self-assigned-author": actors.author,
        }.get(role, actors.assignee)
        task = author.create(
            TaskCreate(
                id=uuid4(),
                title="Original",
                description="Original description",
                assignee_id=initial_assignee,
                event_date=DAY,
                event_time=time(9),
                event_description="Original event",
            )
        )
        if source != TaskStatus.OPEN:
            # Seed a source status without creating prior history for the test.
            task.status = source
            session.flush()
        actor_id = {
            "current-assignee": actors.assignee,
            "unrelated": actors.outsider,
            "previous-assignee": actors.assignee,
        }.get(role, actors.author)
        if role == "previous-assignee":
            author.update(task.id, task.version, TaskPatch(assignee_id=actors.outsider))
        return task.id, parent.id, actor_id


def snapshot(
    database: sessionmaker[Session], actor_id: UUID, task_id: UUID
) -> tuple[dict[str, object], list[tuple[object, ...]]]:
    with database.begin() as session:
        service = TaskService(session, actor_id)
        task = service.get(task_id)
        return (
            {col.key: getattr(task, col.key) for col in Task.__table__.columns},
            [
                (
                    row.id,
                    row.task_id,
                    row.actor_id,
                    row.old_status,
                    row.new_status,
                    row.created_at,
                )
                for row in service.history(task_id)
            ],
        )


@pytest.mark.parametrize(("role", "content_allowed", "assign_allowed"), ROLES)
@pytest.mark.parametrize(
    "operation",
    (
        "view",
        "title",
        "description",
        "parent_id",
        "event_date",
        "event_time",
        "event_description",
        "assign",
        "remove",
        "reassign",
        "status",
    ),
)
def test_full_permission_matrix(
    database: sessionmaker[Session],
    actors: Actors,
    role: str,
    content_allowed: bool,
    assign_allowed: bool,
    operation: str,
) -> None:
    task_id, parent_id, actor_id = seed_role(database, actors, role)
    before, history = snapshot(database, actors.author, task_id)
    with database.begin() as session:
        service = TaskService(session, actor_id)
        task = service.get(task_id)
        assert task.id == task_id and task.title == "Original"
        permissions = task_permissions(task, actor_id)
        assert permissions.editable_fields == (
            (CONTENT if content_allowed else set())
            | ({"assignee_id"} if assign_allowed else set())
        )
        assert permissions.can_assign == assign_allowed
        assert permissions.allowed_transitions == (
            (TaskStatus.IN_PROGRESS, TaskStatus.DONE) if content_allowed else ()
        )
        version = task.version
        if operation == "view":
            assert task.author_id == actors.author
            allowed = False
        elif operation == "status":
            allowed = content_allowed
            if allowed:
                service.transition(task_id, version, TaskStatus.DONE)
            else:
                with pytest.raises(TaskPermissionDenied):
                    service.transition(task_id, version, TaskStatus.DONE)
        else:
            candidates: dict[str, object] = {
                "title": "Changed",
                "description": "Changed description",
                "parent_id": parent_id,
                "event_date": date(2026, 11, 27),
                "event_time": time(15),
                "event_description": "Changed event",
                "assign": task.assignee_id
                if task.assignee_id is not None
                else actors.assignee,
                "remove": None,
                "reassign": actors.author
                if task.assignee_id != actors.author
                else actors.assignee,
            }
            field = operation if operation in CONTENT else "assignee_id"
            value = candidates[operation]
            allowed = content_allowed if field in CONTENT else assign_allowed
            patch = TaskPatch.model_validate({field: value})
            if allowed:
                service.update(task_id, version, patch)
            else:
                with pytest.raises(TaskPermissionDenied):
                    service.update(task_id, version, patch)

    after, entries = snapshot(database, actors.author, task_id)
    if not allowed:
        assert (after, entries) == (before, history)
    else:
        assert after["version"] == version + 1
        assert after["updated_at"] != before["updated_at"]
        unchanged = set(before) - {"version", "updated_at"}
        if operation == "status":
            assert after["status"] == TaskStatus.DONE
            assert len(entries) == 1
            assert entries[0][1:5] == (
                task_id,
                actor_id,
                TaskStatus.OPEN,
                TaskStatus.DONE,
            )
            unchanged.remove("status")
        else:
            assert after[field] == value
            assert entries == history
            unchanged.remove(field)
        assert {key: after[key] for key in unchanged} == {
            key: before[key] for key in unchanged
        }


@pytest.mark.parametrize(("role", "owner", "_assign"), ROLES)
@pytest.mark.parametrize("source", STATUSES)
@pytest.mark.parametrize("target", STATUSES)
def test_every_status_pair_for_every_role(
    database: sessionmaker[Session],
    actors: Actors,
    role: str,
    owner: bool,
    _assign: bool,
    source: TaskStatus,
    target: TaskStatus,
) -> None:
    task_id, _, actor_id = seed_role(database, actors, role, source)
    before, previous = snapshot(database, actors.author, task_id)
    assert before["status"] == source and previous == []
    with database.begin() as session:
        service = TaskService(session, actor_id)
        task = service.get(task_id)
        allowed = (
            tuple(status for status in STATUSES if status != source) if owner else ()
        )
        assert task_permissions(task, actor_id).allowed_transitions == allowed
        if not owner:
            with pytest.raises(TaskPermissionDenied):
                service.transition(task_id, task.version, target)
        elif source == target:
            with pytest.raises(InvalidTask, match="different"):
                service.transition(task_id, task.version, target)
        else:
            service.transition(task_id, task.version, target)

    after, history = snapshot(database, actors.author, task_id)
    if not owner or source == target:
        assert (after, history) == (before, previous)
    else:
        assert after["status"] == target
        assert len(history) == 1
        assert history[0][1:5] == (task_id, actor_id, source, target)
        assert after["updated_at"] != before["updated_at"]
        assert (
            isinstance(before["version"], int)
            and after["version"] == before["version"] + 1
        )


@pytest.mark.parametrize(
    ("actor", "new_assignee", "change_title", "allowed"),
    (
        ("author", "author", True, False),
        ("author", None, True, False),
        ("author", "outsider", True, False),
        ("assignee", "outsider", True, True),
        ("outsider", "outsider", False, False),
        ("outsider", None, False, False),
    ),
)
def test_combined_assignment_changes_are_atomic(
    database: sessionmaker[Session],
    actors: Actors,
    actor: str,
    new_assignee: str | None,
    change_title: bool,
    allowed: bool,
) -> None:
    task_id, _, _ = seed_role(database, actors, "current-assignee")
    before = snapshot(database, actors.author, task_id)
    replacement = getattr(actors, new_assignee) if new_assignee is not None else None
    changes = {"assignee_id": replacement}
    if change_title:
        changes["title"] = "Transferred"
    patch = TaskPatch.model_validate(changes)
    with database.begin() as session:
        service = TaskService(session, getattr(actors, actor))
        if allowed:
            service.update(task_id, 1, patch)
        else:
            with pytest.raises(TaskPermissionDenied):
                service.update(task_id, 1, patch)
    if not allowed:
        assert snapshot(database, actors.author, task_id) == before
    else:
        after, entries = snapshot(database, actors.author, task_id)
        assert (after["title"], after["assignee_id"], after["version"]) == (
            "Transferred",
            actors.outsider,
            2,
        )
        assert entries == []
        with database.begin() as session:
            with pytest.raises(TaskPermissionDenied):
                TaskService(session, actors.assignee).update(
                    task_id, 2, TaskPatch(title="Lost access")
                )
        assert snapshot(database, actors.author, task_id) == (after, entries)


@pytest.mark.parametrize(
    "field",
    (
        "id",
        "author_id",
        "status",
        "version",
        "created_at",
        "updated_at",
        "create_fingerprint",
    ),
)
def test_immutable_and_status_fields_cannot_be_patched(
    database: sessionmaker[Session],
    actors: Actors,
    field: str,
) -> None:
    task_id, _, _ = seed_role(database, actors, "assigned-author")
    before = snapshot(database, actors.author, task_id)
    with database.begin():
        with pytest.raises(ValidationError, match="Extra inputs"):
            TaskPatch.model_validate({"assignee_id": None, field: "attempt"})
    assert snapshot(database, actors.author, task_id) == before
