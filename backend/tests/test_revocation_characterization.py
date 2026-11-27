"""PostgreSQL authorization boundary regressions replacing TD-001's characterization."""

from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from threading import Event
from uuid import UUID

import pytest
from httpx2 import Response
from sqlalchemy import func, select, update

from app import task_routes
from app.api_dependencies import AuthorizedRequest
from app.auth_models import LoginSession
from app.auth_service import (
    cleanup,
    issue_session,
    lock_admission,
    revoke_account,
    token_hash,
)
from app.google_oidc import GoogleIdentity
from app.models import Task
from app.tasks import TaskService
from tests.auth_fixtures import Browser
from tests.auth_fixtures import browser as browser
from tests.auth_fixtures import signing_keys as signing_keys
from tests.test_api import assert_error, make_task, member, task_body
from tests.test_api_concurrency import queue_peer
from tests.test_permission_audit import snapshot
from tests.test_transaction_audit import wait_for_worker

pytestmark = pytest.mark.postgres
SHARED = "%pg_advisory_xact_lock_shared%"


def pause_after_service(monkeypatch: pytest.MonkeyPatch) -> tuple[Event, Event]:
    inside = Event()
    resume = Event()
    original = task_routes.run_task

    def pause[T](access: AuthorizedRequest, operation: Callable[[TaskService], T]) -> T:
        def held(service: TaskService) -> T:
            try:
                return operation(service)
            finally:
                inside.set()
                assert resume.wait(timeout=8), (
                    "test did not release the authorized transaction"
                )

        return original(access, held)

    monkeypatch.setattr(task_routes, "run_task", pause)
    return inside, resume


def committed(
    browser: Browser, actor: UUID, task_id: UUID
) -> tuple[dict[str, object], list[tuple[object, ...]]] | None:
    with browser.database.begin() as session:
        if session.get(Task, task_id) is None:
            return None
    return snapshot(browser.database, actor, task_id)


@pytest.mark.parametrize("revocation_first", [True, False])
@pytest.mark.parametrize(
    "action",
    [
        "root",
        "child",
        "replay",
        "content",
        "assign",
        "combined",
        "move",
        "status",
        "read",
    ],
)
def test_actor_revocation_orders_every_task_operation(
    browser: Browser,
    monkeypatch: pytest.MonkeyPatch,
    action: str,
    revocation_first: bool,
) -> None:
    actor, auth = member(browser, "author")
    other, _ = member(browser, "assignee")
    parent = make_task(browser, auth)["id"]
    body = task_body()
    changes: dict[str, object] = {}
    path, method = "/api/tasks", "POST"
    task_id = UUID(str(body["id"]))
    if action == "child":
        body["parent_id"] = parent
    elif action == "replay":
        assert browser.client.post(path, headers=auth, json=body).status_code == 200
    elif action not in {"root", "child"}:
        task_id = UUID(str(make_task(browser, auth)["id"]))
        path = f"/api/tasks/{task_id}"
        method = "PATCH"
        changes_by_action: dict[str, dict[str, object]] = {
            "content": {"title": "Updated"},
            "assign": {"assignee_id": other},
            "combined": {"assignee_id": other, "description": "Updated"},
            "move": {"parent_id": UUID(str(parent))},
            "status": {"status": "done"},
            "read": {},
        }
        changes = changes_by_action[action]
        body = {
            "expected_version": 1,
            **{key: str(value) for key, value in changes.items()},
        }
        if action == "status":
            path += "/transition"
            method = "POST"
            body = {"expected_version": 1, "target_status": "done"}
        elif action == "read":
            method = "GET"

    def operation() -> Response:
        return browser.client.request(
            method, path, headers=auth, json=body if method != "GET" else None
        )

    before = committed(browser, actor, task_id)
    parent_before = snapshot(browser.database, actor, UUID(str(parent)))
    with ThreadPoolExecutor(max_workers=2) as executor:
        if revocation_first:
            with browser.database.begin() as operator:
                assert revoke_account(operator, "author@example.test")
                queued = queue_peer(executor, operator, operation, SHARED, 1)
            assert_error(queued.result(timeout=8), 401, "authentication_required")
        else:
            inside, resume = pause_after_service(monkeypatch)
            pending = executor.submit(operation)
            try:
                assert inside.wait(timeout=5)
                with browser.database.begin() as observer:
                    revoking = wait_for_worker(
                        executor,
                        observer,
                        browser.database,
                        lambda session: revoke_account(session, "author@example.test"),
                        "advisory",
                    )
                    assert committed(browser, actor, task_id) == before
            finally:
                resume.set()
            assert pending.result(timeout=8).status_code == 200
            revoking.result(timeout=8)
            assert_error(operation(), 401, "authentication_required")

    after = committed(browser, actor, task_id)
    assert snapshot(browser.database, actor, UUID(str(parent))) == parent_before
    if revocation_first or action in {"read", "replay"}:
        assert after == before
    else:
        assert after is not None
        row, entries = after
        assert row["id"] == task_id and row["author_id"] == actor
        if before is None:
            assert row["version"] == 1 and row["parent_id"] == (
                UUID(str(parent)) if action == "child" else None
            )
        else:
            assert row["updated_at"] != before[0]["updated_at"]
            assert row == before[0] | changes | {
                "version": 2,
                "updated_at": row["updated_at"],
            }
        assert len(entries) == int(action == "status")
        if entries:
            assert entries[0][1:5] == (task_id, actor, "open", "done")


@pytest.mark.parametrize("action", ["logout", "rotation", "cleanup"])
@pytest.mark.parametrize("invalidation_first", [True, False])
def test_session_invalidation_orders_with_protected_operation(
    browser: Browser,
    monkeypatch: pytest.MonkeyPatch,
    action: str,
    invalidation_first: bool,
) -> None:
    actor, auth = member(browser, "author")
    token = auth["Cookie"].split("=", 1)[1]
    task_id = UUID(str(make_task(browser, auth)["id"]))
    path = f"/api/tasks/{task_id}"
    before = snapshot(browser.database, actor, task_id)

    def change() -> Response:
        return browser.client.patch(
            path, headers=auth, json={"expected_version": 1, "title": "New"}
        )

    def rotate() -> str:
        return issue_session(
            browser.database,
            GoogleIdentity("author", "author@example.test", "Author"),
            token,
            3600,
        )

    def revoke_session() -> None:
        with browser.database.begin() as session:
            lock_admission(session, exclusive=True)
            session.execute(
                update(LoginSession)
                .where(LoginSession.token_hash == token_hash(token))
                .values(expires_at=func.clock_timestamp())
            )
            assert cleanup(session)[0] == 1

    def logout() -> Response:
        return browser.client.post("/api/auth/logout", headers=auth)

    invalidators: dict[str, Callable[[], object]] = {
        "logout": logout,
        "rotation": rotate,
        "cleanup": revoke_session,
    }
    invalidate = invalidators[action]
    with ThreadPoolExecutor(max_workers=2) as executor:
        if invalidation_first:
            invalidate()
            assert_error(change(), 401, "authentication_required")
            assert snapshot(browser.database, actor, task_id) == before
        else:
            inside, resume = pause_after_service(monkeypatch)
            pending = executor.submit(change)
            try:
                assert inside.wait(timeout=5)
                with browser.database.begin() as observer:
                    invalidating = queue_peer(
                        executor,
                        observer,
                        invalidate,
                        "%FROM sessions%FOR UPDATE%"
                        if action == "logout"
                        else "%pg_advisory_xact_lock(%",
                        1,
                    )
                    assert snapshot(browser.database, actor, task_id) == before
            finally:
                resume.set()
            assert pending.result(timeout=8).status_code == 200
            invalidating.result(timeout=8)
            row, history = snapshot(browser.database, actor, task_id)
            assert row == before[0] | {
                "title": "New",
                "version": 2,
                "updated_at": row["updated_at"],
            }
            assert history == before[1] and row["updated_at"] != before[0]["updated_at"]
    assert_error(browser.client.get(path, headers=auth), 401, "authentication_required")


def test_expiry_is_checked_after_session_row_lock_wait(browser: Browser) -> None:
    actor, auth = member(browser, "author")
    hashed = token_hash(auth["Cookie"].split("=", 1)[1])
    task_id = UUID(str(make_task(browser, auth)["id"]))
    before = snapshot(browser.database, actor, task_id)
    with ThreadPoolExecutor(max_workers=1) as executor:
        with browser.database.begin() as operator:
            # Control the expiry clock for this exact row while the request waits.
            operator.execute(
                update(LoginSession)
                .where(LoginSession.token_hash == hashed)
                .values(expires_at=func.clock_timestamp())
            )
            queued = queue_peer(
                executor,
                operator,
                partial(browser.client.get, f"/api/tasks/{task_id}", headers=auth),
                "%FROM sessions%FOR SHARE%",
                1,
            )
        assert_error(queued.result(timeout=8), 401, "authentication_required")
    assert snapshot(browser.database, actor, task_id) == before


def test_failed_revocation_releases_the_admission_gate(browser: Browser) -> None:
    _, auth = member(browser, "author")
    with pytest.raises(RuntimeError, match="abort revocation"):
        with browser.database.begin() as operator:
            assert revoke_account(operator, "author@example.test")
            raise RuntimeError("abort revocation")
    assert browser.client.get("/api/tasks", headers=auth).status_code == 200


def test_self_and_crossed_assignments_do_not_invert_the_lock_order(
    browser: Browser,
) -> None:
    first, first_auth = member(browser, "author")
    second, second_auth = member(browser, "assignee")
    own = UUID(str(make_task(browser, first_auth, assignee_id=str(first))["id"]))
    target = UUID(str(make_task(browser, second_auth)["id"]))

    def assign(task_id: UUID, headers: dict[str, str], destination: UUID) -> Response:
        return browser.client.patch(
            f"/api/tasks/{task_id}",
            headers=headers,
            json={"expected_version": 1, "assignee_id": str(destination)},
        )

    with ThreadPoolExecutor(max_workers=4) as executor:
        with browser.database.begin() as observer:
            observer.execute(
                select(Task.id).where(Task.id.in_([own, target])).with_for_update()
            )
            first_write = queue_peer(
                executor,
                observer,
                partial(assign, own, first_auth, second),
                "%FROM tasks%FOR UPDATE%",
                1,
            )
            second_write = queue_peer(
                executor,
                observer,
                partial(assign, target, second_auth, first),
                "%FROM tasks%FOR UPDATE%",
                2,
            )
            revocations = [
                wait_for_worker(
                    executor,
                    observer,
                    browser.database,
                    partial(revoke_account, address=address),
                    "advisory",
                )
                for address in ("author@example.test", "assignee@example.test")
            ]
        assert first_write.result(timeout=8).status_code == 200
        assert second_write.result(timeout=8).status_code == 200
        for revocation in revocations:
            revocation.result(timeout=8)
    for actor, auth, row, destination in (
        (first, first_auth, own, second),
        (second, second_auth, target, first),
    ):
        recorded, history = snapshot(browser.database, actor, row)
        assert recorded["version"] == 2 and recorded["assignee_id"] == destination
        assert recorded["author_id"] == actor and history == []
        assert_error(
            browser.client.get(f"/api/tasks/{row}", headers=auth),
            401,
            "authentication_required",
        )


def test_rejected_mutation_releases_waiting_revocation(
    browser: Browser, monkeypatch: pytest.MonkeyPatch
) -> None:
    actor, auth = member(browser, "author")
    task_id = UUID(str(make_task(browser, auth)["id"]))
    before = snapshot(browser.database, actor, task_id)
    inside, resume = pause_after_service(monkeypatch)
    with ThreadPoolExecutor(max_workers=2) as executor:
        pending = executor.submit(
            browser.client.patch,
            f"/api/tasks/{task_id}",
            headers=auth,
            json={"expected_version": 2, "title": "Must not commit"},
        )
        try:
            assert inside.wait(timeout=5)
            with browser.database.begin() as observer:
                revoking = wait_for_worker(
                    executor,
                    observer,
                    browser.database,
                    partial(revoke_account, address="author@example.test"),
                    "advisory",
                )
        finally:
            resume.set()
        assert_error(pending.result(timeout=8), 409, "task_conflict")
        revoking.result(timeout=8)
    assert snapshot(browser.database, actor, task_id) == before
