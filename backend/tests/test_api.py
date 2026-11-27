from uuid import UUID, uuid4

import pytest
from httpx2 import Response
from sqlalchemy import insert, text

from app.auth_service import revoke_account
from app.models import Task, TaskStatus
from tests.auth_fixtures import Browser
from tests.auth_fixtures import browser as browser
from tests.auth_fixtures import signing_keys as signing_keys
from tests.test_permission_audit import snapshot

pytestmark = pytest.mark.postgres


def headers(browser: Browser, token: str, profile: dict[str, str]) -> dict[str, str]:
    return {
        "Cookie": f"{browser.config.session_cookie}={token}",
        "Origin": browser.config.origin,
        "X-CSRF-Token": profile["csrf_token"],
    }


def member(browser: Browser, name: str) -> tuple[UUID, dict[str, str]]:
    browser.client.cookies.clear()
    token, profile = browser.login(f"{name}@example.test", name)
    return UUID(profile["id"]), headers(browser, token, profile)


def task_body(**extra: object) -> dict[str, object]:
    return {"id": str(uuid4()), "title": "Original", **extra}


def assert_error(response: Response, status: int, code: str) -> None:
    assert response.status_code == status, response.text
    assert set(response.json()) == {"error"}
    assert set(response.json()["error"]) == {"code", "message"}
    assert response.json()["error"]["code"] == code
    assert response.headers["cache-control"] == "no-store"


def make_task(
    browser: Browser, auth: dict[str, str], **extra: object
) -> dict[str, object]:
    response = browser.client.post("/api/tasks", json=task_body(**extra), headers=auth)
    assert response.status_code == 200, response.text
    result: dict[str, object] = response.json()
    assert "create_fingerprint" not in result
    return result


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("GET", "/api/users/me"),
        ("GET", "/api/users"),
        ("POST", "/api/auth/logout"),
        ("GET", "/api/tasks"),
        ("POST", "/api/tasks"),
        ("GET", "/api/tasks/{id}"),
        ("PATCH", "/api/tasks/{id}"),
        ("POST", "/api/tasks/{id}/transition"),
        ("GET", "/api/tasks/{id}/ancestors"),
        ("GET", "/api/tasks/{id}/history"),
        ("GET", "/api/events"),
    ],
)
@pytest.mark.parametrize("credential", ("missing", "invalid", "well-formed-unknown"))
def test_every_protected_operation_requires_a_live_session(
    browser: Browser, method: str, path: str, credential: str
) -> None:
    request_headers = {}
    if credential != "missing":
        value = "not-valid" if credential == "invalid" else "Z" * 43
        request_headers["Cookie"] = f"{browser.config.session_cookie}={value}"
    response = browser.client.request(
        method,
        path.format(id=uuid4()),
        json={} if method in {"POST", "PATCH"} else None,
        headers=request_headers,
    )
    assert_error(response, 401, "authentication_required")
    assert "location" not in response.headers


@pytest.mark.parametrize(
    ("role", "can_edit", "can_assign"),
    [
        ("unassigned-author", True, True),
        ("self-assigned-author", True, True),
        ("assigned-author", False, True),
        ("assignee", True, True),
        ("unrelated", False, False),
        ("former-assignee", False, False),
    ],
)
def test_http_permission_matrix(
    browser: Browser, role: str, can_edit: bool, can_assign: bool
) -> None:
    author, author_auth = member(browser, "author")
    assignee, assignee_auth = member(browser, "assignee")
    outsider, outsider_auth = member(browser, "outsider")
    parent = make_task(browser, author_auth)["id"]
    assigned = (
        None
        if role == "unassigned-author"
        else author
        if role == "self-assigned-author"
        else assignee
    )
    actor_auth = {
        "assignee": assignee_auth,
        "unrelated": outsider_auth,
        "former-assignee": assignee_auth,
    }.get(role, author_auth)
    fields = {
        "title",
        "description",
        "parent_id",
        "event_date",
        "event_time",
        "event_description",
    }
    for operation, value in (
        ("title", "Edited"),
        ("description", "New description"),
        ("parent_id", parent),
        ("event_date", "2026-03-29"),
        ("event_time", "02:30"),
        ("event_description", "Call"),
        ("assign", str(assigned or assignee)),
        ("remove", None),
        ("reassign", str(outsider)),
        ("status", "done"),
    ):
        task = make_task(
            browser,
            author_auth,
            assignee_id=str(assigned) if assigned else None,
            event_date="2026-10-25",
        )
        task_id = UUID(str(task["id"]))
        path = f"/api/tasks/{task_id}"
        version = 1
        if role == "former-assignee":
            assert (
                browser.client.patch(
                    path,
                    json={"assignee_id": str(outsider), "expected_version": 1},
                    headers=author_auth,
                ).status_code
                == 200
            )
            version = 2
        before = snapshot(browser.database, author, task_id)
        view = browser.client.get(path, headers=actor_auth)
        assert view.status_code == 200 and view.json()["id"] == str(task_id)
        assert view.json()["permissions"] == {
            "editable_fields": sorted(
                (fields if can_edit else set())
                | ({"assignee_id"} if can_assign else set())
            ),
            "can_assign": can_assign,
            "allowed_transitions": ["in_progress", "done"] if can_edit else [],
        }
        if operation == "status":
            response = browser.client.post(
                f"{path}/transition",
                json={"expected_version": version, "target_status": value},
                headers=actor_auth,
            )
            allowed = can_edit
        else:
            field = operation if operation in fields else "assignee_id"
            response = browser.client.patch(
                path,
                json={"expected_version": version, field: value},
                headers=actor_auth,
            )
            allowed = can_edit if field in fields else can_assign
        if allowed:
            assert response.status_code == 200, response.text
            assert response.json()["version"] == version + 1
            after, entries = snapshot(browser.database, author, task_id)
            assert after["version"] == version + 1
            if operation == "status":
                assert len(entries) == 1 and after["status"] == TaskStatus.DONE
            else:
                assert entries == []
        else:
            assert_error(response, 403, "task_forbidden")
            assert snapshot(browser.database, author, task_id) == before


def test_http_combined_updates_and_immutable_fields(browser: Browser) -> None:
    author, author_auth = member(browser, "author")
    assignee, assignee_auth = member(browser, "assignee")
    outsider, outsider_auth = member(browser, "outsider")
    task = make_task(
        browser,
        author_auth,
        assignee_id=str(assignee),
        description="Original description",
    )
    task_id = UUID(str(task["id"]))
    path = f"/api/tasks/{task_id}"
    initial = snapshot(browser.database, author, task_id)
    for pretend in (str(author), None, str(outsider)):
        response = browser.client.patch(
            path,
            json={
                "expected_version": 1,
                "assignee_id": pretend,
                "title": "Forbidden",
            },
            headers=author_auth,
        )
        assert_error(response, 403, "task_forbidden")
        assert snapshot(browser.database, author, task_id) == initial
    for payload in (
        {"assignee_id": str(outsider)},
        {"assignee_id": None},
        {"description": "Forbidden"},
    ):
        response = browser.client.patch(
            path,
            json={"expected_version": 1, **payload},
            headers={**outsider_auth, "X-Actor-Id": str(assignee)},
        )
        assert_error(response, 403, "task_forbidden")
        assert snapshot(browser.database, author, task_id) == initial
    for field in (
        "actor_id",
        "author_id",
        "id",
        "status",
        "version",
        "created_at",
        "updated_at",
        "create_fingerprint",
    ):
        response = browser.client.patch(
            path,
            json={"expected_version": 1, "assignee_id": None, field: "spoof"},
            headers=assignee_auth,
        )
        assert_error(response, 422, "invalid_request")
        assert snapshot(browser.database, author, task_id) == initial
    for field in ("actor_id", "author_id", "status"):
        assert_error(
            browser.client.post(
                "/api/tasks",
                json=task_body(**{field: str(outsider)}),
                headers=author_auth,
            ),
            422,
            "invalid_request",
        )
    response = browser.client.patch(
        path,
        json={
            "expected_version": 1,
            "assignee_id": str(outsider),
            "title": "Transferred",
        },
        headers=assignee_auth,
    )
    assert response.status_code == 200
    assert response.json()["permissions"]["editable_fields"] == []
    after = snapshot(browser.database, author, task_id)
    assert after[0]["title"] == "Transferred" and after[0]["assignee_id"] == outsider
    assert_error(
        browser.client.patch(
            path, json={"expected_version": 2, "title": "Late"}, headers=assignee_auth
        ),
        403,
        "task_forbidden",
    )
    assert snapshot(browser.database, author, task_id) == after


def test_http_task_contract_status_history_paths_and_optimistic_writes(
    browser: Browser,
) -> None:
    author, auth = member(browser, "author")
    _, other = member(browser, "other")
    body = task_body(title="  Root  ", description="Keep me")
    root_response = browser.client.post("/api/tasks", json=body, headers=auth)
    assert root_response.status_code == 200 and root_response.json()["title"] == "Root"
    root = root_response.json()
    root_id = UUID(root["id"])
    root_path = f"/api/tasks/{root_id}"
    child = make_task(browser, auth, parent_id=root["id"])
    child_path = f"/api/tasks/{child['id']}"
    assert browser.client.get(f"{child_path}/ancestors", headers=auth).json() == [
        root["id"]
    ]
    assert browser.client.get(f"{root_path}/ancestors", headers=auth).json() == []
    assert_error(
        browser.client.patch(
            root_path,
            json={"expected_version": 1, "parent_id": child["id"]},
            headers=auth,
        ),
        422,
        "invalid_task",
    )
    assert_error(
        browser.client.patch(root_path, json={"expected_version": 1}, headers=auth),
        422,
        "invalid_task",
    )
    assert_error(
        browser.client.patch(
            root_path,
            json={"expected_version": True, "title": "Wrong version"},
            headers=auth,
        ),
        422,
        "invalid_request",
    )
    assert snapshot(browser.database, author, root_id)[0]["version"] == 1
    unchanged = browser.client.patch(
        root_path, json={"expected_version": 1, "title": "Root"}, headers=auth
    )
    assert (
        unchanged.json()["description"] == "Keep me"
        and unchanged.json()["version"] == 2
    )
    assert_error(
        browser.client.patch(
            root_path, json={"expected_version": 1, "description": None}, headers=auth
        ),
        409,
        "task_conflict",
    )
    cleared = browser.client.patch(
        root_path, json={"expected_version": 2, "description": None}, headers=auth
    )
    assert cleared.json()["description"] is None and cleared.json()["version"] == 3
    assert (
        browser.client.post("/api/tasks", json=body, headers=auth).json()
        == cleared.json()
    )
    assert_error(
        browser.client.post(
            "/api/tasks", json={**body, "title": "New payload"}, headers=auth
        ),
        409,
        "task_conflict",
    )
    assert_error(
        browser.client.post("/api/tasks", json=body, headers=other),
        409,
        "task_conflict",
    )

    previous = "open"
    transitions = ["in_progress", "done", "open", "done", "in_progress", "open"]
    expected = []
    for version, status in enumerate(transitions, start=3):
        reply = browser.client.post(
            f"{root_path}/transition",
            json={"expected_version": version, "target_status": status},
            headers=auth,
        )
        assert reply.status_code == 200 and reply.json()["version"] == version + 1
        expected.append((previous, status))
        previous = status
        assert browser.client.get(child_path, headers=auth).json()["status"] == "open"
    history = browser.client.get(f"{root_path}/history", headers=other).json()
    assert [(item["old_status"], item["new_status"]) for item in history] == expected
    assert all(
        item["task_id"] == root["id"] and item["actor_id"] == str(author)
        for item in history
    )
    before = snapshot(browser.database, author, root_id)
    assert_error(
        browser.client.post(
            f"{root_path}/transition",
            json={"expected_version": 9, "target_status": "open"},
            headers=auth,
        ),
        422,
        "invalid_task",
    )
    assert_error(
        browser.client.post(
            f"{root_path}/transition",
            json={"expected_version": 1, "target_status": "done"},
            headers=auth,
        ),
        409,
        "task_conflict",
    )
    assert snapshot(browser.database, author, root_id) == before
    missing = f"/api/tasks/{uuid4()}"
    for suffix in ("", "/ancestors", "/history"):
        assert_error(
            browser.client.get(missing + suffix, headers=auth), 404, "task_not_found"
        )
    assert_error(browser.client.delete(root_path, headers=auth), 404, "not_found")
    unsupported = browser.client.put(root_path, headers=auth)
    assert_error(unsupported, 405, "method_not_allowed")
    assert "allow" in unsupported.headers
    assert_error(browser.client.get("/api/unknown"), 404, "not_found")
    assert_error(browser.client.get("/missing"), 404, "not_found")


def test_http_calendar_matches_tree_scope_and_keeps_local_dates(
    browser: Browser,
) -> None:
    author, auth = member(browser, "author")
    assignee, other = member(browser, "assignee")
    root = make_task(browser, auth, title="Context", event_date="2026-10-25")
    timed = make_task(
        browser,
        auth,
        title="Timed",
        parent_id=root["id"],
        assignee_id=str(assignee),
        event_date="2026-10-25",
        event_time="02:30",
        event_description="Local",
    )
    all_day = make_task(browser, other, title="All day", event_date="2026-10-25")
    make_task(browser, other, title="Excluded end", event_date="2026-10-26")
    make_task(browser, other, title="Excluded start", event_date="2026-10-24")
    assert (
        browser.client.post(
            f"/api/tasks/{all_day['id']}/transition",
            json={"expected_version": 1, "target_status": "done"},
            headers=other,
        ).status_code
        == 200
    )
    params = {"from": "2026-10-25", "to": "2026-10-26"}
    response = browser.client.get("/api/events", params=params, headers=other)
    assert response.status_code == 200
    events = response.json()
    assert [event["task_id"] for event in events] == [all_day["id"], timed["id"]]
    assert events[0]["event_time"] is None and events[0]["status"] == "done"
    assert events[0]["author_id"] == str(assignee)
    assert events[0]["assignee_id"] is None and events[0]["assignee_name"] is None
    assert events[1] == {
        "task_id": timed["id"],
        "parent_id": root["id"],
        "author_id": str(author),
        "assignee_id": str(assignee),
        "assignee_name": "Example User",
        "title": "Timed",
        "event_description": "Local",
        "event_date": "2026-10-25",
        "event_time": "02:30:00",
        "status": "open",
    }
    tree = browser.client.get("/api/tasks", headers=other).json()
    assert tree[0]["has_event"] and tree[1]["has_event"]
    without_event = make_task(browser, other)
    refreshed = browser.client.get("/api/tasks", headers=other).json()
    assert (
        next(node for node in refreshed if node["id"] == without_event["id"])[
            "has_event"
        ]
        is False
    )
    assert [(node["id"], node["matches_scope"]) for node in tree[:2]] == [
        (root["id"], False),
        (timed["id"], True),
    ]
    response = browser.client.get(
        "/api/events", params={**params, "scope": "all"}, headers=other
    )
    assert [row["task_id"] for row in response.json()] == [
        all_day["id"],
        root["id"],
        timed["id"],
    ]
    assert (
        browser.client.get(
            "/api/events",
            params={"from": "2026-01-01", "to": "2027-01-02"},
            headers=other,
        ).status_code
        == 200
    )
    for end in ("2026-10-25", "2026-10-24", "2027-10-28"):
        assert_error(
            browser.client.get(
                "/api/events", params={**params, "to": end}, headers=other
            ),
            422,
            "invalid_task",
        )
    for change in ({"from": "not-a-date"}, {"scope": "invalid"}):
        assert_error(
            browser.client.get(
                "/api/events", params={**params, **change}, headers=other
            ),
            422,
            "invalid_request",
        )
    path = f"/api/tasks/{timed['id']}"
    assert (
        browser.client.patch(
            path, json={"expected_version": 1, "assignee_id": None}, headers=auth
        ).status_code
        == 200
    )
    assert [
        row["task_id"]
        for row in browser.client.get(
            "/api/events", params=params, headers=other
        ).json()
    ] == [all_day["id"]]
    assert {
        row["task_id"]
        for row in browser.client.get("/api/events", params=params, headers=auth).json()
    } == {root["id"], timed["id"]}
    invalid = browser.client.patch(
        path,
        json={"expected_version": 2, "event_date": None, "event_time": "03:00"},
        headers=auth,
    )
    assert_error(invalid, 422, "invalid_task")
    restored = browser.client.patch(
        path, json={"expected_version": 2, "event_date": None}, headers=auth
    )
    assert restored.json()["event_time"] is restored.json()["event_description"] is None
    assert (
        snapshot(browser.database, author, UUID(str(timed["id"])))[0]["event_date"]
        is None
    )


def test_revoked_user_hidden_and_new_assignment_rejected_but_replay_preserved(
    browser: Browser,
) -> None:
    author, auth = member(browser, "author")
    assignee, _ = member(browser, "assignee")
    body = task_body(assignee_id=str(assignee))
    created = browser.client.post("/api/tasks", json=body, headers=auth)
    assert created.status_code == 200
    with browser.database.begin() as session:
        assert revoke_account(session, "assignee@example.test")
    assert [
        row["id"] for row in browser.client.get("/api/users", headers=auth).json()
    ] == [str(author)]
    assert (
        browser.client.post("/api/tasks", json=body, headers=auth).json()
        == created.json()
    )
    another = browser.client.post(
        "/api/tasks", json=task_body(assignee_id=str(assignee)), headers=auth
    )
    assert_error(another, 422, "assignee_ineligible")


def test_ownership_display_retains_a_revoked_assignees_name(browser: Browser) -> None:
    author, auth = member(browser, "author")
    assignee, _ = member(browser, "former")
    task = make_task(browser, auth, assignee_id=str(assignee), event_date="2026-11-26")
    with browser.database.begin() as session:
        assert revoke_account(session, "former@example.test")

    assert [
        person["id"] for person in browser.client.get("/api/users", headers=auth).json()
    ] == [str(author)]
    for url, params, key in (
        ("/api/tasks", {"scope": "all"}, "id"),
        (
            "/api/events",
            {"scope": "all", "from": "2026-11-26", "to": "2026-11-27"},
            "task_id",
        ),
    ):
        response = browser.client.get(url, params=params, headers=auth)
        assert response.status_code == 200
        (item,) = response.json()
        assert item[key] == task["id"]
        assert item["author_id"] == str(author)
        assert item["assignee_id"] == str(assignee)
        assert item["assignee_name"] == "Example User"
        assert {"email", "google_sub"}.isdisjoint(item)


def test_http_flat_hierarchy_preserves_deep_ancestor_paths(browser: Browser) -> None:
    actor, auth = member(browser, "author")
    leaf = uuid4()
    ids = [uuid4() for _ in range(1050)] + [leaf]
    # Bulk fixture population has no role in the HTTP write path.
    with browser.database.begin() as session:
        session.connection().execute(
            insert(Task),
            [
                {
                    "id": task_id,
                    "author_id": actor,
                    "title": "Node",
                    "create_fingerprint": "0" * 64,
                    "parent_id": ids[index - 1] if index else None,
                }
                for index, task_id in enumerate(ids)
            ],
        )
    response = browser.client.get("/api/tasks", headers=auth)
    assert response.status_code == 200 and len(response.json()) == len(ids)
    assert browser.client.get(f"/api/tasks/{leaf}/ancestors", headers=auth).json() == [
        str(item) for item in ids[:-1]
    ]


@pytest.mark.parametrize(
    ("sqlstate", "status", "code"),
    [
        ("23514", 500, "internal_error"),
        ("40001", 409, "transaction_conflict"),
    ],
)
def test_http_commit_failure_rolls_back_and_sanitizes_error(
    browser: Browser,
    caplog: pytest.LogCaptureFixture,
    sqlstate: str,
    status: int,
    code: str,
) -> None:
    actor, auth = member(browser, "author")
    task = make_task(browser, auth)
    task_id = UUID(str(task["id"]))
    before = snapshot(browser.database, actor, task_id)
    with browser.database.begin() as session:
        session.execute(
            text(f"""
            CREATE FUNCTION fail_test_commit() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                RAISE EXCEPTION USING ERRCODE = '{sqlstate}',
                    MESSAGE = 'sensitive-test-placeholder';
            END;
            $$
        """)
        )
        session.execute(
            text("""
            CREATE CONSTRAINT TRIGGER fail_test_commit
            AFTER INSERT ON task_status_history
            DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
            EXECUTE FUNCTION fail_test_commit()
        """)
        )
    path = f"/api/tasks/{task_id}/transition"
    body = {"expected_version": 1, "target_status": "done"}
    response = browser.client.post(path, json=body, headers=auth)
    assert_error(response, status, code)
    assert "sensitive-test-placeholder" not in response.text + caplog.text
    assert snapshot(browser.database, actor, task_id) == before
    with browser.database.begin() as session:
        session.execute(text("DROP TRIGGER fail_test_commit ON task_status_history"))
    assert browser.client.post(path, json=body, headers=auth).status_code == 200
    after, entries = snapshot(browser.database, actor, task_id)
    assert after["version"] == 2 and len(entries) == 1


def test_csrf_is_required_for_every_task_mutation(browser: Browser) -> None:
    actor, auth = member(browser, "author")
    task_id = UUID(str(make_task(browser, auth)["id"]))
    path = f"/api/tasks/{task_id}"
    before = snapshot(browser.database, actor, task_id)
    for method, endpoint, payload in (
        ("POST", "/api/tasks", task_body()),
        ("PATCH", path, {"expected_version": 1, "title": "Change"}),
        (
            "POST",
            path + "/transition",
            {"expected_version": 1, "target_status": "done"},
        ),
    ):
        for rejected in (
            {"Cookie": auth["Cookie"]},
            {**auth, "Origin": "https://evil.invalid"},
            {**auth, "X-CSRF-Token": "invalid"},
        ):
            assert_error(
                browser.client.request(
                    method, endpoint, json=payload, headers=rejected
                ),
                403,
                "csrf_rejected",
            )
    assert snapshot(browser.database, actor, task_id) == before
