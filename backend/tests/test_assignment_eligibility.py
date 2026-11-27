from concurrent.futures import ThreadPoolExecutor
from uuid import UUID

import pytest
from httpx2 import Response
from sqlalchemy import func, select

from app.assignment_service import AdmittedTaskService
from app.auth_service import revoke_account
from app.models import Task, User
from app.task_inputs import TaskCreate, TaskPatch
from tests.auth_fixtures import Browser
from tests.auth_fixtures import browser as browser
from tests.auth_fixtures import signing_keys as signing_keys
from tests.test_api import assert_error, make_task, member, task_body
from tests.test_api_concurrency import queue_peer
from tests.test_permission_audit import snapshot
from tests.test_transaction_audit import wait_for_worker

pytestmark = pytest.mark.postgres


def test_http_assignment_lifecycle(browser: Browser) -> None:
    author, auth = member(browser, "author")
    old, old_auth = member(browser, "old")
    active, _ = member(browser, "replacement")
    with browser.database.begin() as session:
        imported = User(
            google_sub="imported-only", email="imported@example.test", name="Imported"
        )
        session.add(imported)
        session.flush()
        never_admitted = imported.id

    body = task_body(assignee_id=str(old))
    created = browser.client.post("/api/tasks", json=body, headers=auth)
    assert created.status_code == 200
    task_id = UUID(created.json()["id"])
    path = f"/api/tasks/{task_id}"
    # Give the task existing history that must survive rejection and revocation.
    assert (
        browser.client.post(
            path + "/transition",
            headers=old_auth,
            json={"expected_version": 1, "target_status": "in_progress"},
        ).status_code
        == 200
    )
    before, history = snapshot(browser.database, author, task_id)
    assert len(history) == 1
    with browser.database.begin() as session:
        assert revoke_account(session, "old@example.test")
    assert snapshot(browser.database, author, task_id) == (before, history)

    replay = browser.client.post("/api/tasks", json=body, headers=auth)
    assert replay.status_code == 200
    assert replay.json()["version"] == 2
    assert replay.json()["assignee_id"] == str(old)
    conflicting = browser.client.post(
        "/api/tasks", json=body | {"title": "Conflict"}, headers=auth
    )
    assert_error(conflicting, 409, "task_conflict")
    for assignee in (old, never_admitted):
        new = task_body(assignee_id=str(assignee))
        reply = browser.client.post("/api/tasks", json=new, headers=auth)
        assert_error(reply, 422, "assignee_ineligible")
        with browser.database.begin() as session:
            assert session.get(Task, UUID(str(new["id"]))) is None

    unchanged = browser.client.patch(
        path, json={"expected_version": 2, "assignee_id": str(old)}, headers=auth
    )
    assert unchanged.status_code == 200
    assert unchanged.json()["version"] == 3
    assert unchanged.json()["assignee_id"] == str(old)
    reply = browser.client.patch(
        path, json={"expected_version": 3, "assignee_id": str(active)}, headers=auth
    )
    assert reply.status_code == 200 and reply.json()["assignee_id"] == str(active)

    # The admitted replacement can edit and transfer atomically.
    _, replacement_auth = member(browser, "replacement")
    updated = snapshot(browser.database, author, task_id)
    for assignee in (old, never_admitted):
        invalid = {"expected_version": 4, "assignee_id": str(assignee)}
        assert_error(
            browser.client.patch(path, json=invalid, headers=auth),
            422,
            "assignee_ineligible",
        )
        assert_error(
            browser.client.patch(
                path,
                json=invalid | {"title": "Must stay original"},
                headers=replacement_auth,
            ),
            422,
            "assignee_ineligible",
        )
        assert snapshot(browser.database, author, task_id) == updated
    ignored = browser.client.patch(
        path, json={"expected_version": 4, "assignee_id": str(old)}, headers=old_auth
    )
    assert_error(ignored, 401, "authentication_required")
    assert snapshot(browser.database, author, task_id) == updated

    cleared = browser.client.patch(
        path, json={"expected_version": 4, "assignee_id": None}, headers=auth
    )
    assert cleared.status_code == 200 and cleared.json()["assignee_id"] is None
    after, final_history = snapshot(browser.database, author, task_id)
    assert after["author_id"] == author and final_history == history


def test_clear_revoked_assignee_and_preserve_other_task_writes(
    browser: Browser,
) -> None:
    author, auth = member(browser, "author")
    revoked, revoked_auth = member(browser, "old")
    outsider, outsider_auth = member(browser, "outsider")
    task = make_task(browser, auth, assignee_id=str(revoked))
    task_id = UUID(str(task["id"]))
    path = f"/api/tasks/{task_id}"
    with browser.database.begin() as session:
        assert revoke_account(session, "old@example.test")
    before = snapshot(browser.database, author, task_id)
    assert_error(
        browser.client.patch(
            path,
            json={"expected_version": 1, "assignee_id": str(outsider)},
            headers=outsider_auth,
        ),
        403,
        "task_forbidden",
    )
    assert snapshot(browser.database, author, task_id) == before
    # An authorized actor can still create a child under an assigned task.
    child = make_task(browser, auth, parent_id=str(task_id))
    assert child["parent_id"] == str(task_id)
    assert snapshot(browser.database, author, task_id) == before
    assert_error(
        browser.client.get(path, headers=revoked_auth), 401, "authentication_required"
    )
    reply = browser.client.patch(
        path, json={"expected_version": 1, "assignee_id": None}, headers=auth
    )
    assert reply.status_code == 200 and reply.json()["assignee_id"] is None


@pytest.mark.parametrize("create", [False, True])
@pytest.mark.parametrize("revocation_first", [False, True])
def test_assignment_revocation_lock_order(
    browser: Browser, create: bool, revocation_first: bool
) -> None:
    author, auth = member(browser, "author")
    target, _ = member(browser, "target")
    assignment = {"assignee_id": str(target)}
    body = task_body(**assignment)
    task_id = UUID(str(body["id"] if create else make_task(browser, auth)["id"]))
    before = None if create else snapshot(browser.database, author, task_id)

    def http_assignment() -> Response:
        if create:
            return browser.client.post("/api/tasks", json=body, headers=auth)
        return browser.client.patch(
            f"/api/tasks/{task_id}",
            json={"expected_version": 1, **assignment},
            headers=auth,
        )

    with (
        ThreadPoolExecutor(max_workers=1) as executor,
        browser.database.begin() as session,
    ):
        if revocation_first:
            assert revoke_account(session, "target@example.test")
            session.flush()
            queued = queue_peer(
                executor, session, http_assignment, "%pg_advisory_xact_lock_shared%", 1
            )
        else:
            service = AdmittedTaskService(session, author)
            if create:
                service.create(TaskCreate.model_validate(body))
            else:
                service.update(task_id, 1, TaskPatch(assignee_id=target))
            revoked = wait_for_worker(
                executor,
                session,
                browser.database,
                lambda worker: revoke_account(worker, "target@example.test"),
                "transactionid",
            )
        session.commit()
        if revocation_first:
            assert_error(queued.result(timeout=5), 422, "assignee_ineligible")
        else:
            revoked.result(timeout=5)

    if revocation_first and create:
        with browser.database.begin() as session:
            assert session.get(Task, task_id) is None
    elif revocation_first:
        assert snapshot(browser.database, author, task_id) == before
    else:
        row, entries = snapshot(browser.database, author, task_id)
        assert row["assignee_id"] == target and row["author_id"] == author
        assert row["version"] == (1 if create else 2)
        assert entries == []
    with browser.database.begin() as session:
        assert session.scalar(select(func.count()).select_from(Task)) == (
            0 if create and revocation_first else 1
        )
