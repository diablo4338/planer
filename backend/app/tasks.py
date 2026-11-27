from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date, time
from enum import StrEnum
from hashlib import sha256
from uuid import UUID

from sqlalchemy import and_, func, or_, select, text
from sqlalchemy.orm import Session
from sqlalchemy.sql.expression import CTE, ColumnElement

from app.models import Task, TaskStatus, TaskStatusHistory, User
from app.task_inputs import TaskCreate, TaskPatch


class TaskError(Exception):
    pass


class TaskNotFound(TaskError):
    pass


class TaskPermissionDenied(TaskError):
    pass


class TaskConflict(TaskError):
    pass


class InvalidTask(TaskError):
    pass


class TaskScope(StrEnum):
    ALL = "all"
    MY = "my"


CONTENT_FIELDS = frozenset(
    {
        "title",
        "description",
        "parent_id",
        "event_date",
        "event_time",
        "event_description",
    }
)
MAX_CALENDAR_DAYS = 366
# One lock per database for all service-level task creation and reparenting.
HIERARCHY_LOCK_KEY = 0x46414D494C59


@dataclass(frozen=True)
class TaskPermissions:
    editable_fields: frozenset[str]
    can_assign: bool
    allowed_transitions: tuple[TaskStatus, ...]


def task_permissions(task: Task, actor_id: UUID) -> TaskPermissions:
    owner = actor_id == (task.assignee_id or task.author_id)
    can_assign = actor_id in (task.author_id, task.assignee_id)
    editable = CONTENT_FIELDS if owner else frozenset()
    if can_assign:
        editable = editable | {"assignee_id"}
    transitions = tuple(status for status in TaskStatus if status != task.status)
    return TaskPermissions(editable, can_assign, transitions if owner else ())


@dataclass
class TaskTreeNode:
    task: Task
    matches_scope: bool
    children: list[TaskTreeNode] = field(default_factory=list)


def build_task_tree(nodes: list[TaskTreeNode]) -> list[TaskTreeNode]:
    # Copy the flat entries so repeat calls do not append duplicate children.
    by_id = {
        node.task.id: TaskTreeNode(node.task, node.matches_scope) for node in nodes
    }
    roots = []
    for node in by_id.values():
        if node.task.parent_id is None:
            roots.append(node)
        else:
            by_id[node.task.parent_id].children.append(node)
    return roots


def _my_tasks(actor_id: UUID) -> ColumnElement[bool]:
    return or_(
        Task.assignee_id == actor_id,
        and_(Task.assignee_id.is_(None), Task.author_id == actor_id),
    )


def _with_ancestors(seed: ColumnElement[bool]) -> CTE:
    chain = select(Task.id, Task.parent_id).where(seed).cte("ancestors", recursive=True)
    return chain.union(
        select(Task.id, Task.parent_id).join(chain, Task.id == chain.c.parent_id)
    )


def _validate_event(
    event_date: date | None, event_time: time | None, event_description: str | None
) -> None:
    if event_date is None and (event_time is not None or event_description is not None):
        raise InvalidTask("Event time and description require an event date")


class TaskService:
    """Run each operation in a caller-managed transaction.

    The actor ID comes from the trusted application layer. Stage 2 establishes
    admission and identity before calling this service. Callers commit or roll
    back with Session.begin() and serialize results before closing the session.
    The session is for service operations, with no pending ORM writes.
    """

    def __init__(self, session: Session, actor_id: UUID) -> None:
        self.session = session
        self.actor_id = actor_id

    def _require_actor(self) -> None:
        if self.session.new or self.session.dirty or self.session.deleted:
            raise RuntimeError("Task service requires a clean ORM session")
        if self.session.scalar(select(User.id).where(User.id == self.actor_id)) is None:
            raise TaskPermissionDenied("Unknown actor")

    def _prepare_write(self) -> None:
        driver = self.session.connection().connection.driver_connection
        if driver is None or driver.autocommit:
            raise RuntimeError("Task writes require a database transaction")
        self._require_actor()

    def _lock_hierarchy(self) -> None:
        # Lock and traversal must be distinct statements with fresh snapshots.
        isolation = self.session.scalar(text("SHOW transaction_isolation"))
        if isolation != "read committed":
            raise RuntimeError("Hierarchy writes require READ COMMITTED isolation")
        self.session.execute(select(func.pg_advisory_xact_lock(HIERARCHY_LOCK_KEY)))

    def _task(self, task_id: UUID, *, lock: bool = False) -> Task:
        query = (
            select(Task)
            .where(Task.id == task_id)
            .execution_options(populate_existing=True)
        )
        if lock:
            query = query.with_for_update()
        task = self.session.scalar(query)
        if task is None:
            raise TaskNotFound("Task does not exist")
        return task

    def _locked_task(self, task_id: UUID, expected_version: int) -> Task:
        task = self._task(task_id, lock=True)
        if task.version != expected_version:
            raise TaskConflict("Task version is stale")
        return task

    def _validate_parent(self, task_id: UUID, parent_id: UUID | None) -> None:
        if parent_id is None:
            return
        if parent_id == task_id:
            raise InvalidTask("A task cannot be its own parent")
        chain = _with_ancestors(Task.id == parent_id)
        candidates = select(chain.c.id).where(chain.c.id.in_((parent_id, task_id)))
        ids = set(self.session.scalars(candidates))
        if parent_id not in ids:
            raise InvalidTask("Parent task does not exist")
        if task_id in ids:
            raise InvalidTask("A task cannot be moved below its descendant")

    def _validate_assignee(self, assignee_id: UUID | None) -> None:
        if (
            assignee_id is not None
            and self.session.scalar(select(User.id).where(User.id == assignee_id))
            is None
        ):
            raise InvalidTask("Assignee does not exist")

    def create(self, data: TaskCreate) -> Task:
        self._prepare_write()
        _validate_event(data.event_date, data.event_time, data.event_description)
        fingerprint = sha256(
            data.model_dump_json(exclude={"id"}).encode("utf-8")
        ).hexdigest()
        self._lock_hierarchy()
        existing = self.session.scalar(
            select(Task)
            .where(Task.id == data.id)
            .execution_options(populate_existing=True)
        )
        if existing is not None:
            if (
                existing.author_id != self.actor_id
                or existing.create_fingerprint != fingerprint
            ):
                raise TaskConflict("Task ID has already been used")
            return existing
        self._validate_parent(data.id, data.parent_id)
        self._validate_assignee(data.assignee_id)
        task = Task(
            **data.model_dump(),
            author_id=self.actor_id,
            create_fingerprint=fingerprint,
        )
        self.session.add(task)
        self.session.flush()
        return task

    def update(self, task_id: UUID, expected_version: int, patch: TaskPatch) -> Task:
        self._prepare_write()
        changes = patch.model_dump(exclude_unset=True)
        if not changes:
            raise InvalidTask("A task patch must include at least one field")
        if "parent_id" in changes:
            self._lock_hierarchy()
        task = self._locked_task(task_id, expected_version)
        permissions = task_permissions(task, self.actor_id)
        if changes.keys() - permissions.editable_fields:
            raise TaskPermissionDenied("One or more task fields cannot be edited")

        if "title" in changes and changes["title"] is None:
            raise InvalidTask("Title cannot be cleared")
        if "parent_id" in changes:
            self._validate_parent(task.id, changes["parent_id"])
        if "assignee_id" in changes and changes["assignee_id"] != task.assignee_id:
            self._validate_assignee(changes["assignee_id"])
        if "event_date" in changes and changes["event_date"] is None:
            changes.setdefault("event_time", None)
            changes.setdefault("event_description", None)
        _validate_event(
            changes.get("event_date", task.event_date),
            changes.get("event_time", task.event_time),
            changes.get("event_description", task.event_description),
        )
        for name, value in changes.items():
            setattr(task, name, value)
        task.version += 1
        self.session.flush()
        return task

    def transition(
        self, task_id: UUID, expected_version: int, target: TaskStatus
    ) -> Task:
        self._prepare_write()
        task = self._locked_task(task_id, expected_version)
        permissions = task_permissions(task, self.actor_id)
        if not permissions.allowed_transitions:
            raise TaskPermissionDenied("Task status cannot be changed")
        if target not in permissions.allowed_transitions:
            raise InvalidTask("Choose a different task status")
        previous = task.status
        task.status = target
        task.version += 1
        self.session.add(
            TaskStatusHistory(
                task_id=task.id,
                actor_id=self.actor_id,
                old_status=previous,
                new_status=target,
            )
        )
        self.session.flush()
        return task

    def get(self, task_id: UUID) -> Task:
        self._require_actor()
        return self._task(task_id)

    def ancestors(self, task_id: UUID) -> list[UUID]:
        self._require_actor()
        chain = _with_ancestors(Task.id == task_id)
        parents = {
            parent: ancestor
            for parent, ancestor in self.session.execute(
                select(chain.c.id, chain.c.parent_id)
            )
        }
        if task_id not in parents:
            raise TaskNotFound("Task does not exist")
        path: list[UUID] = []
        parent_id = parents[task_id]
        while parent_id is not None:
            path.append(parent_id)
            parent_id = parents.pop(parent_id)
        return path[::-1]

    def list_tasks(self, scope: TaskScope) -> list[TaskTreeNode]:
        self._require_actor()
        ordering = (Task.created_at, Task.id)
        if scope == TaskScope.ALL:
            tasks = self.session.scalars(
                select(Task)
                .order_by(*ordering)
                .execution_options(populate_existing=True)
            )
            return [TaskTreeNode(task, True) for task in tasks]
        if scope != TaskScope.MY:
            raise InvalidTask("Unknown task scope")
        matches = _my_tasks(self.actor_id)
        chain = _with_ancestors(matches)
        query = (
            select(Task, func.coalesce(matches, False))
            .join(chain, Task.id == chain.c.id)
            .order_by(*ordering)
            .execution_options(populate_existing=True)
        )
        return [
            TaskTreeNode(task, matched) for task, matched in self.session.execute(query)
        ]

    def events(self, scope: TaskScope, start: date, end: date) -> list[Task]:
        self._require_actor()
        if not 1 <= (end - start).days <= MAX_CALENDAR_DAYS:
            raise InvalidTask(f"Calendar range must be 1 to {MAX_CALENDAR_DAYS} days")
        query = select(Task).where(Task.event_date >= start, Task.event_date < end)
        if scope == TaskScope.MY:
            query = query.where(_my_tasks(self.actor_id))
        elif scope != TaskScope.ALL:
            raise InvalidTask("Unknown task scope")
        query = query.order_by(
            Task.event_date, Task.event_time.asc().nulls_first(), Task.title, Task.id
        )
        return list(
            self.session.scalars(query.execution_options(populate_existing=True))
        )

    def history(self, task_id: UUID) -> list[TaskStatusHistory]:
        self.get(task_id)
        return list(
            self.session.scalars(
                select(TaskStatusHistory)
                .where(TaskStatusHistory.task_id == task_id)
                .order_by(TaskStatusHistory.created_at, TaskStatusHistory.id)
            )
        )
