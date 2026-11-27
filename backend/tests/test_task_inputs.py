from datetime import UTC, time
from uuid import uuid4

import pytest
from pydantic import ValidationError

from app.task_inputs import TaskCreate, TaskPatch


@pytest.mark.parametrize(
    "payload",
    [
        {"title": "  "},
        {"title": "bad\x00title"},
        {"title": "a" * 201},
        {"description": "a" * 20_001},
        {"event_description": "a" * 20_001},
        {"event_time": time(12, tzinfo=UTC)},
        {"status": "done"},
        {"author_id": uuid4()},
        {"version": 2},
        {"id": uuid4()},
    ],
)
def test_patch_rejects_invalid_and_noneditable_input(
    payload: dict[str, object],
) -> None:
    with pytest.raises(ValidationError):
        TaskPatch.model_validate(payload)


def test_create_requires_id_and_title() -> None:
    with pytest.raises(ValidationError):
        TaskCreate.model_validate({"title": "title"})
    with pytest.raises(ValidationError):
        TaskCreate.model_validate({"id": uuid4()})


def test_normalization_preserves_omitted_and_explicit_null() -> None:
    assert TaskCreate(id=uuid4(), title="  title  ").title == "title"
    assert TaskPatch().model_dump(exclude_unset=True) == {}
    assert TaskPatch(assignee_id=None).model_dump(exclude_unset=True) == {
        "assignee_id": None
    }


@pytest.mark.parametrize("size", (1, 200))
def test_valid_text_limits_and_literal_plain_text(size: int) -> None:
    description = "<b>literal text</b>".ljust(20_000, "x")
    task = TaskCreate(
        id=uuid4(),
        title=" " + "x" * size + " ",
        description=description,
        event_description=description,
    )
    assert task.title == "x" * size
    assert task.description == task.event_description == description
