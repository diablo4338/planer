from __future__ import annotations

from collections.abc import Callable, Iterable
from datetime import date, datetime
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Query
from pydantic import BaseModel, ConfigDict, Field, WithJsonSchema
from sqlalchemy import ARRAY, Uuid, any_, literal, select
from sqlalchemy.orm import Session

from app.api_dependencies import AuthorizedRequest, Reader, Writer
from app.api_errors import errors
from app.assignment_service import AdmittedTaskService
from app.models import Task, TaskStatus, User
from app.task_inputs import EventTime, TaskCreate, TaskPatch
from app.tasks import TaskScope, TaskService, task_permissions

router = APIRouter(prefix="/api", tags=["tasks"])
LocalTime = Annotated[
    EventTime,
    WithJsonSchema(
        {
            "type": "string",
            "format": "partial-time",
            "description": "Local wall-clock HH:mm[:ss[.ffffff]] without UTC offset.",
        }
    ),
]
AttributeModel = ConfigDict(from_attributes=True)
Version = Annotated[int, Field(strict=True, ge=1)]


class CreateTask(TaskCreate):
    event_time: LocalTime | None = None


class UpdateTask(TaskPatch):
    expected_version: Version
    event_time: LocalTime | None = None


class TransitionTask(BaseModel):
    model_config = ConfigDict(extra="forbid")

    expected_version: Version
    target_status: TaskStatus


class TaskSummary(BaseModel):
    model_config = AttributeModel

    id: UUID
    parent_id: UUID | None
    author_id: UUID
    assignee_id: UUID | None
    title: str
    status: TaskStatus
    created_at: datetime
    updated_at: datetime
    version: int


class TaskDetails(TaskSummary):
    description: str | None
    event_date: date | None
    event_time: LocalTime | None
    event_description: str | None
    permissions: PermissionInfo


class PermissionInfo(BaseModel):
    editable_fields: list[str]
    can_assign: bool
    allowed_transitions: tuple[TaskStatus, ...]


class TreeTask(TaskSummary):
    matches_scope: bool
    has_event: bool
    assignee_name: str | None


class StatusEntry(BaseModel):
    model_config = AttributeModel

    id: UUID
    task_id: UUID
    actor_id: UUID
    old_status: TaskStatus
    new_status: TaskStatus
    created_at: datetime


class CalendarEvent(BaseModel):
    task_id: UUID
    parent_id: UUID | None
    author_id: UUID
    assignee_id: UUID | None
    assignee_name: str | None
    title: str
    event_description: str | None
    event_date: date
    event_time: LocalTime | None
    status: TaskStatus


def assignee_names(session: Session, tasks: Iterable[Task]) -> dict[UUID, str]:
    # Existing assignments can outlive admission. Resolve names from users,
    # scoped to the task response, independently of the assignment picker.
    ids = {task.assignee_id for task in tasks if task.assignee_id is not None}
    if not ids:
        return {}
    target_ids = literal(list(ids), ARRAY(Uuid()))
    rows = session.execute(
        select(User.id, User.name).where(User.id == any_(target_ids))
    )
    return {user_id: name for user_id, name in rows}


def details(task: Task, actor_id: UUID) -> TaskDetails:
    permission = task_permissions(task, actor_id)
    return TaskDetails(
        **TaskSummary.model_validate(task).model_dump(),
        description=task.description,
        event_date=task.event_date,
        event_time=task.event_time,
        event_description=task.event_description,
        permissions=PermissionInfo(
            editable_fields=sorted(permission.editable_fields),
            can_assign=permission.can_assign,
            allowed_transitions=permission.allowed_transitions,
        ),
    )


def run_task[T](access: AuthorizedRequest, operation: Callable[[TaskService], T]) -> T:
    return operation(AdmittedTaskService(access.session, access.principal.id))


@router.get("/tasks", operation_id="listTasks", responses=errors(401, 403, 422))
def list_tasks(access: Reader, scope: TaskScope = TaskScope.MY) -> list[TreeTask]:
    def list_tree(service: TaskService) -> list[TreeTask]:
        nodes = service.list_tasks(scope)
        names = assignee_names(service.session, (node.task for node in nodes))
        return [
            TreeTask(
                **TaskSummary.model_validate(node.task).model_dump(),
                matches_scope=node.matches_scope,
                has_event=node.task.event_date is not None,
                assignee_name=names.get(node.task.assignee_id)
                if node.task.assignee_id is not None
                else None,
            )
            for node in nodes
        ]

    return run_task(access, list_tree)


@router.get(
    "/tasks/{task_id}", operation_id="getTask", responses=errors(401, 403, 404, 422)
)
def get_task(access: Reader, task_id: UUID) -> TaskDetails:
    return run_task(
        access,
        lambda service: details(service.get(task_id), access.principal.id),
    )


@router.post(
    "/tasks",
    operation_id="createTask",
    description=(
        "New assignees must be active admitted users (422 assignee_ineligible). "
        "Exact creation retries remain valid."
    ),
    responses=errors(401, 403, 409, 422),
)
def create_task(access: Writer, body: CreateTask) -> TaskDetails:
    return run_task(
        access,
        lambda service: details(service.create(body), access.principal.id),
    )


@router.patch(
    "/tasks/{task_id}",
    operation_id="updateTask",
    description=(
        "Changing an assignee to an ineligible user returns 422 assignee_ineligible. "
        "Clearing or preserving an assignment is allowed subject to permissions."
    ),
    responses=errors(401, 403, 404, 409, 422),
)
def update_task(access: Writer, task_id: UUID, body: UpdateTask) -> TaskDetails:
    patch = TaskPatch.model_validate(
        body.model_dump(exclude_unset=True, exclude={"expected_version"})
    )
    return run_task(
        access,
        lambda service: details(
            service.update(task_id, body.expected_version, patch), access.principal.id
        ),
    )


@router.post(
    "/tasks/{task_id}/transition",
    operation_id="transitionTask",
    responses=errors(401, 403, 404, 409, 422),
)
def transition_task(access: Writer, task_id: UUID, body: TransitionTask) -> TaskDetails:
    return run_task(
        access,
        lambda service: details(
            service.transition(task_id, body.expected_version, body.target_status),
            access.principal.id,
        ),
    )


@router.get(
    "/tasks/{task_id}/ancestors",
    operation_id="getTaskAncestors",
    responses=errors(401, 403, 404, 422),
)
def ancestors(access: Reader, task_id: UUID) -> list[UUID]:
    return run_task(access, lambda service: service.ancestors(task_id))


@router.get(
    "/tasks/{task_id}/history",
    operation_id="getTaskHistory",
    responses=errors(401, 403, 404, 422),
)
def history(access: Reader, task_id: UUID) -> list[StatusEntry]:
    return run_task(
        access,
        lambda service: [
            StatusEntry.model_validate(row) for row in service.history(task_id)
        ],
    )


@router.get("/events", operation_id="listEvents", responses=errors(401, 403, 422))
def events(
    access: Reader,
    start: Annotated[
        date, Query(alias="from", description="Inclusive local calendar date.")
    ],
    end: Annotated[
        date,
        Query(
            alias="to",
            description="Exclusive local calendar date, at most 366 days after from.",
        ),
    ],
    scope: TaskScope = TaskScope.MY,
) -> list[CalendarEvent]:
    def list_events(service: TaskService) -> list[CalendarEvent]:
        tasks = service.events(scope, start, end)
        names = assignee_names(service.session, tasks)
        return [
            CalendarEvent.model_validate(
                {
                    "task_id": task.id,
                    "parent_id": task.parent_id,
                    "author_id": task.author_id,
                    "assignee_id": task.assignee_id,
                    "assignee_name": names.get(task.assignee_id)
                    if task.assignee_id is not None
                    else None,
                    "title": task.title,
                    "event_date": task.event_date,
                    "event_time": task.event_time,
                    "event_description": task.event_description,
                    "status": task.status,
                }
            )
            for task in tasks
        ]

    return run_task(access, list_events)
