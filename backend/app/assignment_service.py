from uuid import UUID

from sqlalchemy import select

from app.auth_models import AllowedAccount
from app.models import User
from app.tasks import InvalidTask, TaskService


class IneligibleAssignee(InvalidTask):
    pass


class AdmittedTaskService(TaskService):
    """Task service for the application with account admission enabled."""

    def _validate_assignee(self, assignee_id: UUID | None) -> None:
        if assignee_id is None:
            return
        super()._validate_assignee(assignee_id)
        # Lock the admission row through commit. Revocation uses FOR UPDATE on
        # this same row and does not acquire task or hierarchy locks.
        enabled = self.session.scalar(
            select(AllowedAccount.enabled)
            .join(User, User.google_sub == AllowedAccount.bound_google_sub)
            .where(User.id == assignee_id)
            .with_for_update(read=True, of=AllowedAccount)
        )
        if enabled is not True:
            raise IneligibleAssignee(
                "Only active admitted users can receive assignments."
            )
