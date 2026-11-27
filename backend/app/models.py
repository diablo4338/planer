from __future__ import annotations

from datetime import date, datetime, time
from enum import StrEnum
from uuid import UUID, uuid4

from sqlalchemy import (
    CheckConstraint,
    Date,
    DateTime,
    Enum,
    FetchedValue,
    ForeignKey,
    Index,
    String,
    Time,
    func,
    text,
)
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship


class Base(DeclarativeBase):
    pass


class TaskStatus(StrEnum):
    OPEN = "open"
    IN_PROGRESS = "in_progress"
    DONE = "done"


task_status_type = Enum(
    TaskStatus,
    name="task_status",
    values_callable=lambda members: [member.value for member in members],
    validate_strings=True,
)


class User(Base):
    __tablename__ = "users"

    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    google_sub: Mapped[str] = mapped_column(unique=True)
    email: Mapped[str]
    name: Mapped[str]
    avatar_url: Mapped[str | None]
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.clock_timestamp()
    )


class Task(Base):
    __tablename__ = "tasks"
    __table_args__ = (
        CheckConstraint("parent_id <> id", name="tasks_parent_not_self"),
        CheckConstraint("version >= 1", name="tasks_positive_version"),
        CheckConstraint("title ~ '[^[:space:]]'", name="tasks_title_not_blank"),
        CheckConstraint(
            "event_date IS NOT NULL OR "
            "(event_time IS NULL AND event_description IS NULL)",
            name="tasks_event_requires_date",
        ),
    )

    id: Mapped[UUID] = mapped_column(primary_key=True)
    parent_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("tasks.id", ondelete="RESTRICT"), index=True
    )
    author_id: Mapped[UUID] = mapped_column(
        ForeignKey("users.id", ondelete="RESTRICT"), index=True
    )
    assignee_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="RESTRICT"), index=True
    )
    title: Mapped[str] = mapped_column(String(200))
    description: Mapped[str | None] = mapped_column(String(20_000))
    status: Mapped[TaskStatus] = mapped_column(
        task_status_type, server_default=text("'open'")
    )
    event_date: Mapped[date | None] = mapped_column(Date, index=True)
    event_time: Mapped[time | None] = mapped_column(Time(timezone=False))
    event_description: Mapped[str | None] = mapped_column(String(20_000))
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.clock_timestamp()
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        server_default=func.clock_timestamp(),
        onupdate=func.clock_timestamp(),
        server_onupdate=FetchedValue(),
    )
    version: Mapped[int] = mapped_column(server_default=text("1"))
    create_fingerprint: Mapped[str] = mapped_column(String(64))

    parent: Mapped[Task | None] = relationship(
        remote_side=[id], back_populates="children", lazy="raise"
    )
    children: Mapped[list[Task]] = relationship(
        back_populates="parent", lazy="raise", passive_deletes="all"
    )

    __mapper_args__ = {"version_id_col": version, "eager_defaults": True}


class TaskStatusHistory(Base):
    __tablename__ = "task_status_history"
    __table_args__ = (
        CheckConstraint(
            "old_status <> new_status", name="task_history_distinct_status"
        ),
        Index("ix_task_history_task_created_id", "task_id", "created_at", "id"),
    )

    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    task_id: Mapped[UUID] = mapped_column(ForeignKey("tasks.id", ondelete="RESTRICT"))
    actor_id: Mapped[UUID] = mapped_column(
        ForeignKey("users.id", ondelete="RESTRICT"), index=True
    )
    old_status: Mapped[TaskStatus] = mapped_column(task_status_type)
    new_status: Mapped[TaskStatus] = mapped_column(task_status_type)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.clock_timestamp()
    )
