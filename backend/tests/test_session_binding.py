from concurrent.futures import ThreadPoolExecutor
from functools import partial

import pytest
from sqlalchemy import func, update

from app.auth_models import AllowedAccount, LoginSession
from app.auth_service import revoke_account, token_hash
from tests.auth_fixtures import Browser
from tests.auth_fixtures import browser as browser
from tests.auth_fixtures import signing_keys as signing_keys
from tests.test_api import assert_error, make_task, member, task_body
from tests.test_api_concurrency import queue_peer

pytestmark = pytest.mark.postgres


@pytest.mark.parametrize("same_user", [False, True])
def test_workspace_endpoints_require_the_exact_initiating_session(
    browser: Browser, same_user: bool, caplog: pytest.LogCaptureFixture
) -> None:
    _, old = member(browser, "author")
    saved = make_task(browser, old, event_date="2026-11-26")
    _, current = member(browser, "author" if same_user else "other")
    assert current["X-CSRF-Token"] != old["X-CSRF-Token"]
    cookie = {"Cookie": current["Cookie"]}
    bootstrap = browser.client.get("/api/users/me", headers=cookie)
    assert bootstrap.status_code == 200
    assert bootstrap.headers["cache-control"] == "no-store"
    assert bootstrap.json()["csrf_token"] == current["X-CSRF-Token"]
    path = f"/api/tasks/{saved['id']}"
    for endpoint in (
        "/api/tasks?scope=all",
        path,
        path + "/ancestors",
        path + "/history",
        "/api/users",
        "/api/events?from=2026-11-26&to=2026-11-27&scope=all",
    ):
        for credentials in (
            cookie,
            {**cookie, "X-CSRF-Token": "untrusted-header"},
            {**cookie, "X-CSRF-Token": old["X-CSRF-Token"]},
        ):
            assert_error(
                browser.client.get(endpoint, headers=credentials),
                403,
                "session_binding_mismatch",
            )
        response = browser.client.get(endpoint, headers=current)
        assert response.status_code == 200
        assert response.headers["cache-control"] == "no-store"
        assert current["X-CSRF-Token"] not in str(response.url) + response.text
    assert old["X-CSRF-Token"] not in caplog.text
    assert current["X-CSRF-Token"] not in caplog.text
    assert old["Cookie"].split("=", 1)[1] not in caplog.text
    assert current["Cookie"].split("=", 1)[1] not in caplog.text


def test_disabled_account_cannot_use_an_existing_session_row(browser: Browser) -> None:
    _, headers = member(browser, "author")
    token = headers["Cookie"].split("=", 1)[1]
    with browser.database.begin() as operator:
        # Model a row left by an earlier authority change so the session join
        # must enforce admission separately from session existence.
        operator.get_one(AllowedAccount, "author@example.test").enabled = False
        assert operator.get(LoginSession, token_hash(token)) is not None
    assert_error(
        browser.client.get("/api/tasks", headers=headers),
        401,
        "authentication_required",
    )
    assert_error(
        browser.client.post("/api/tasks", headers=headers, json=task_body()),
        401,
        "authentication_required",
    )


def test_concurrent_logout_deletes_only_the_initiating_session(
    browser: Browser,
) -> None:
    _, first = member(browser, "author")
    _, second = member(browser, "author")
    digest = token_hash(first["Cookie"].split("=", 1)[1])
    logout = partial(browser.client.post, "/api/auth/logout", headers=first)
    with ThreadPoolExecutor(max_workers=2) as executor:
        with browser.database.begin() as blocker:
            blocker.get_one(LoginSession, digest, with_for_update=True)
            futures = [
                queue_peer(
                    executor, blocker, logout, "%FROM sessions%FOR UPDATE%", index
                )
                for index in (1, 2)
            ]
        responses = [future.result(timeout=8) for future in futures]
    assert sorted(response.status_code for response in responses) == [204, 401]
    assert all("set-cookie" not in response.headers for response in responses)
    assert_error(
        browser.client.get("/api/tasks", headers=first), 401, "authentication_required"
    )
    assert browser.client.get("/api/tasks", headers=second).status_code == 200


def test_revoked_cookie_cannot_clear_a_later_session(browser: Browser) -> None:
    _, old = member(browser, "author")
    with browser.database.begin() as operator:
        assert revoke_account(operator, "author@example.test")
    _, fresh = member(browser, "author")
    response = browser.client.post("/api/auth/logout", headers=old)
    assert_error(response, 401, "authentication_required")
    assert "set-cookie" not in response.headers
    assert browser.client.get("/api/tasks", headers=fresh).status_code == 200


def test_expired_logout_does_not_mutate_any_cookie(browser: Browser) -> None:
    _, old = member(browser, "author")
    _, fresh = member(browser, "author")
    hashed = token_hash(old["Cookie"].split("=", 1)[1])
    with browser.database.begin() as operator:
        operator.execute(
            update(LoginSession)
            .where(LoginSession.token_hash == hashed)
            .values(expires_at=func.clock_timestamp())
        )
    response = browser.client.post("/api/auth/logout", headers=old)
    assert_error(response, 401, "authentication_required")
    assert "set-cookie" not in response.headers
    assert browser.client.get("/api/tasks", headers=fresh).status_code == 200
