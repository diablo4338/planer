from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor
from functools import partial
from time import monotonic, sleep
from uuid import UUID

import pytest
from httpx2 import Response
from sqlalchemy import func, select, text
from sqlalchemy.orm import Session

from app.models import Task
from app.tasks import HIERARCHY_LOCK_KEY
from tests.auth_fixtures import Browser
from tests.auth_fixtures import browser as browser
from tests.auth_fixtures import signing_keys as signing_keys
from tests.test_api import make_task, member, task_body
from tests.test_permission_audit import snapshot
from tests.test_transaction_audit import committed_graph

pytestmark = pytest.mark.postgres


def queue_peer[T](
    executor: ThreadPoolExecutor,
    blocker: Session,
    operation: Callable[[], T],
    query_pattern: str,
    count: int,
) -> Future[T]:
    peer = executor.submit(operation)
    deadline = monotonic() + 5
    pending = text(
        "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() "
        "AND pid <> pg_backend_pid() AND wait_event_type = 'Lock' "
        "AND query LIKE :pattern"
    )
    while True:
        blocker.execute(select(func.pg_stat_clear_snapshot()))
        if blocker.scalar(pending, {"pattern": query_pattern}) == count:
            return peer
        assert not peer.done(), (
            "HTTP request finished before its database lock was released"
        )
        assert monotonic() < deadline, (
            "HTTP request failed to reach the expected database lock"
        )
        sleep(0.01)


@pytest.mark.parametrize(
    "race",
    ("edit-edit", "reassign-edit", "reassign-status", "status-status"),
)
def test_http_conflicting_task_writes_use_independent_transactions(
    browser: Browser, race: str
) -> None:
    author, author_auth = member(browser, "author")
    assignee, assignee_auth = member(browser, "assignee")
    new_assignee, _ = member(browser, "successor")
    assigned = race.startswith("reassign")
    task = make_task(
        browser, author_auth, assignee_id=str(assignee) if assigned else None
    )
    task_id = UUID(str(task["id"]))
    path = f"/api/tasks/{task_id}"
    before, _ = snapshot(browser.database, author, task_id)
    winner_updates: dict[str, object]
    client = browser.client
    if race == "edit-edit":

        def first() -> Response:
            return client.patch(
                path,
                json={"expected_version": 1, "title": "Winner"},
                headers=author_auth,
            )

        winner_updates = {"title": "Winner"}
    elif assigned:

        def first() -> Response:
            return client.patch(
                path,
                json={"expected_version": 1, "assignee_id": str(new_assignee)},
                headers=author_auth,
            )

        winner_updates = {"assignee_id": new_assignee}
    else:

        def first() -> Response:
            return client.post(
                f"{path}/transition",
                json={"expected_version": 1, "target_status": "in_progress"},
                headers=author_auth,
            )

        winner_updates = {"status": "in_progress"}

    def second() -> Response:
        auth = assignee_auth if assigned else author_auth
        if race.endswith("status"):
            return client.post(
                f"{path}/transition",
                json={"expected_version": 1, "target_status": "done"},
                headers=auth,
            )
        return client.patch(
            path, json={"expected_version": 1, "description": "Stale"}, headers=auth
        )

    with ThreadPoolExecutor(max_workers=2) as executor:
        with browser.database.begin() as blocker:
            blocker.execute(select(Task.id).where(Task.id == task_id).with_for_update())
            front = queue_peer(executor, blocker, first, "%FROM tasks%FOR UPDATE%", 1)
            back = queue_peer(executor, blocker, second, "%FROM tasks%FOR UPDATE%", 2)
        assert front.result(timeout=10).status_code == 200
        lost = back.result(timeout=10)
        assert (
            lost.status_code == 409 and lost.json()["error"]["code"] == "task_conflict"
        )

    after, history = snapshot(browser.database, author, task_id)
    assert after["updated_at"] != before["updated_at"]
    assert after == before | winner_updates | {
        "version": 2,
        "updated_at": after["updated_at"],
    }
    if race == "status-status":
        assert len(history) == 1 and history[0][1:5] == (
            task_id,
            author,
            "open",
            "in_progress",
        )
    else:
        assert history == []
    if assigned:
        denied = client.patch(
            path, json={"expected_version": 2, "title": "Former"}, headers=assignee_auth
        )
        assert denied.status_code == 403
        assert snapshot(browser.database, author, task_id) == (after, history)


@pytest.mark.parametrize("size", [2, 3])
def test_http_cycle_races_are_serialized_until_commit(
    browser: Browser, size: int
) -> None:
    actor, auth = member(browser, "author")
    ids = [UUID(str(make_task(browser, auth)["id"])) for _ in range(size)]

    def move(index: int) -> Response:
        return browser.client.patch(
            f"/api/tasks/{ids[index]}",
            json={"expected_version": 1, "parent_id": str(ids[(index + 1) % size])},
            headers=auth,
        )

    with ThreadPoolExecutor(max_workers=size) as executor:
        with browser.database.begin() as blocker:
            blocker.execute(select(func.pg_advisory_xact_lock(HIERARCHY_LOCK_KEY)))
            futures = [
                queue_peer(
                    executor,
                    blocker,
                    partial(move, index),
                    "%pg_advisory_xact_lock%",
                    index + 1,
                )
                for index in range(size)
            ]
        results = [future.result(timeout=10) for future in futures]
    assert [response.status_code for response in results].count(422) == 1
    graph = committed_graph(browser.database)
    for index, response in enumerate(results):
        task, history = snapshot(browser.database, actor, ids[index])
        if response.status_code == 422:
            assert response.json()["error"]["code"] == "invalid_task"
            assert graph[ids[index]] is None and task["version"] == 1
        else:
            assert response.status_code == 200
            assert graph[ids[index]] == ids[(index + 1) % size] and task["version"] == 2
        assert history == []


@pytest.mark.parametrize("different_payload", [False, True])
def test_http_concurrent_duplicate_creation_is_idempotent(
    browser: Browser, different_payload: bool
) -> None:
    actor, auth = member(browser, "author")
    body = task_body()
    retry = {**body, "title": "Different"} if different_payload else body

    def create(payload: dict[str, object]) -> Response:
        return browser.client.post("/api/tasks", json=payload, headers=auth)

    with ThreadPoolExecutor(max_workers=2) as executor:
        with browser.database.begin() as blocker:
            blocker.execute(select(func.pg_advisory_xact_lock(HIERARCHY_LOCK_KEY)))
            first = queue_peer(
                executor, blocker, lambda: create(body), "%pg_advisory_xact_lock%", 1
            )
            second = queue_peer(
                executor, blocker, lambda: create(retry), "%pg_advisory_xact_lock%", 2
            )
        winner = first.result(timeout=10)
        replay = second.result(timeout=10)
    assert winner.status_code == 200
    if different_payload:
        assert (
            replay.status_code == 409
            and replay.json()["error"]["code"] == "task_conflict"
        )
    else:
        assert replay.status_code == 200 and replay.json() == winner.json()
    task_id = UUID(str(body["id"]))
    assert committed_graph(browser.database) == {task_id: None}
    row, history = snapshot(browser.database, actor, task_id)
    assert row["title"] == body["title"] and row["version"] == 1 and history == []
