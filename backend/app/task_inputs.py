from datetime import date, time
from typing import Annotated
from uuid import UUID

from pydantic import AfterValidator, BaseModel, ConfigDict, StringConstraints


def local_wall_time(value: time) -> time:
    if value.tzinfo is not None:
        raise ValueError("Event time must be a local time without a UTC offset")
    return value


def database_text(value: str) -> str:
    if "\x00" in value:
        raise ValueError("Text must not contain a null character")
    return value


Title = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=1, max_length=200),
    AfterValidator(database_text),
]
Description = Annotated[
    str, StringConstraints(max_length=20_000), AfterValidator(database_text)
]
EventTime = Annotated[time, AfterValidator(local_wall_time)]


class TaskFields(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    description: Description | None = None
    parent_id: UUID | None = None
    assignee_id: UUID | None = None
    event_date: date | None = None
    event_time: EventTime | None = None
    event_description: Description | None = None


class TaskPatch(TaskFields):
    title: Title | None = None


class TaskCreate(TaskFields):
    id: UUID
    title: Title
