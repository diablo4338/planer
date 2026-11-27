"""Create the task domain tables."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0001_task_domain"
down_revision = None
branch_labels = None
depends_on = None

status = postgresql.ENUM(
    "open", "in_progress", "done", name="task_status", create_type=False
)


def upgrade() -> None:
    status.create(op.get_bind())
    op.create_table(
        "users",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("google_sub", sa.String(), nullable=False, unique=True),
        sa.Column("email", sa.String(), nullable=False),
        sa.Column("name", sa.String(), nullable=False),
        sa.Column("avatar_url", sa.String()),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.clock_timestamp(),
            nullable=False,
        ),
    )
    op.create_table(
        "tasks",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "parent_id", sa.Uuid(), sa.ForeignKey("tasks.id", ondelete="RESTRICT")
        ),
        sa.Column(
            "author_id",
            sa.Uuid(),
            sa.ForeignKey("users.id", ondelete="RESTRICT"),
            nullable=False,
        ),
        sa.Column(
            "assignee_id", sa.Uuid(), sa.ForeignKey("users.id", ondelete="RESTRICT")
        ),
        sa.Column("title", sa.String(200), nullable=False),
        sa.Column("description", sa.String(20_000)),
        sa.Column("status", status, server_default=sa.text("'open'"), nullable=False),
        sa.Column("event_date", sa.Date()),
        sa.Column("event_time", sa.Time(timezone=False)),
        sa.Column("event_description", sa.String(20_000)),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.clock_timestamp(),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.clock_timestamp(),
            nullable=False,
        ),
        sa.Column("version", sa.Integer(), server_default=sa.text("1"), nullable=False),
        sa.Column("create_fingerprint", sa.String(64), nullable=False),
        sa.CheckConstraint("parent_id <> id", name="tasks_parent_not_self"),
        sa.CheckConstraint("version >= 1", name="tasks_positive_version"),
        sa.CheckConstraint("title ~ '[^[:space:]]'", name="tasks_title_not_blank"),
        sa.CheckConstraint(
            "event_date IS NOT NULL OR "
            "(event_time IS NULL AND event_description IS NULL)",
            name="tasks_event_requires_date",
        ),
    )
    for column in ("parent_id", "author_id", "assignee_id", "event_date"):
        op.create_index(f"ix_tasks_{column}", "tasks", [column])

    op.create_table(
        "task_status_history",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "task_id",
            sa.Uuid(),
            sa.ForeignKey("tasks.id", ondelete="RESTRICT"),
            nullable=False,
        ),
        sa.Column(
            "actor_id",
            sa.Uuid(),
            sa.ForeignKey("users.id", ondelete="RESTRICT"),
            nullable=False,
        ),
        sa.Column("old_status", status, nullable=False),
        sa.Column("new_status", status, nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.clock_timestamp(),
            nullable=False,
        ),
        sa.CheckConstraint(
            "old_status <> new_status", name="task_history_distinct_status"
        ),
    )
    op.create_index(
        "ix_task_history_task_created_id",
        "task_status_history",
        ["task_id", "created_at", "id"],
    )
    op.create_index(
        "ix_task_status_history_actor_id", "task_status_history", ["actor_id"]
    )


def downgrade() -> None:
    op.drop_table("task_status_history")
    op.drop_table("tasks")
    op.drop_table("users")
    status.drop(op.get_bind())
