from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from functools import partial
from threading import Event
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import func, select, text, update

from app.api_errors import APIError
from app.auth_config import AuthConfig
from app.auth_models import AllowedAccount, LoginSession, OAuthState
from app.auth_routes import OAuthThrottle
from app.auth_service import (
    add_account,
    cleanup,
    issue_session,
    lock_admission,
    revoke_account,
    token_hash,
)
from app.google_oidc import GoogleIdentity
from app.main import app
from app.models import Task, User
from app.task_inputs import TaskCreate
from app.tasks import TaskService
from tests.auth_fixtures import CLIENT_ID, EMAIL, SUBJECT, Browser
from tests.auth_fixtures import browser as browser
from tests.auth_fixtures import signing_keys as signing_keys
from tests.test_api_concurrency import queue_peer

pytestmark = pytest.mark.postgres


def test_distinct_callbacks_with_same_incoming_session_leave_two_sessions(
    browser: Browser,
) -> None:
    old_token, old_user = browser.login()
    second_email = "second@example.test"
    with browser.database.begin() as session:
        add_account(session, second_email)
    session_cookie = browser.config.session_cookie
    binding_cookie = browser.config.binding_cookie

    # Each callback carries its original binding and the same incoming session.
    # Neither request can observe the other callback's Set-Cookie response.
    tokens = []
    for email, subject in ((EMAIL, SUBJECT), (second_email, "google-456")):
        browser.provider.claims.update(email=email, sub=subject)
        state, binding = browser.start()
        reply = browser.client.get(
            "/api/auth/callback",
            params={"state": state, "code": "fixture-code"},
            headers={
                "Cookie": f"{session_cookie}={old_token}; {binding_cookie}={binding}"
            },
        )
        assert reply.status_code == 303
        tokens.append(reply.cookies[session_cookie])

    def headers(token: str) -> dict[str, str]:
        return {"Cookie": f"{session_cookie}={token}"}

    def bootstrap_status(token: str) -> int:
        return browser.client.get("/api/users/me", headers=headers(token)).status_code

    assert bootstrap_status(old_token) == 401
    first, second = tokens
    first_user = browser.client.get("/api/users/me", headers=headers(first))
    second_user = browser.client.get("/api/users/me", headers=headers(second))
    assert first_user.status_code == second_user.status_code == 200
    assert first_user.json()["id"] == old_user["id"]
    assert second_user.json()["email"] == second_email
    stale = headers(second) | {"X-CSRF-Token": first_user.json()["csrf_token"]}
    assert browser.client.get("/api/tasks", headers=stale).status_code == 403
    rejected_logout = browser.client.post(
        "/api/auth/logout", headers=stale | {"Origin": browser.config.origin}
    )
    assert rejected_logout.status_code == 403

    logout = browser.client.post(
        "/api/auth/logout",
        headers=headers(first)
        | {
            "Origin": browser.config.origin,
            "X-CSRF-Token": first_user.json()["csrf_token"],
        },
    )
    assert logout.status_code == 204
    assert "set-cookie" not in logout.headers
    assert bootstrap_status(first) == 401
    assert bootstrap_status(second) == 200
    with browser.database.begin() as session:
        assert revoke_account(session, second_email)
    assert bootstrap_status(second) == 401


@pytest.mark.parametrize("browser", [False, True], indirect=True)
def test_signed_google_login_binds_identity_and_rotates_cookie(
    browser: Browser,
) -> None:
    assert browser.client.get("/api/users/me").status_code == 401
    with browser.database.begin() as session:
        add_account(session, " ALLOWED@EXAMPLE.TEST ")
    state, binding = browser.start(return_to="https://example.invalid/redirect")
    with browser.database.begin() as session:
        saved = session.get_one(OAuthState, token_hash(state))
        assert saved.state_hash != state and saved.binding_hash == token_hash(binding)
        assert saved.nonce == browser.provider.nonce

    response = browser.client.get(
        "/api/auth/callback",
        params={"state": state, "code": "fixture-code", "next": "//host.invalid"},
        headers={
            "Cookie": f"{browser.config.binding_cookie}={binding}; "
            f"{browser.config.session_cookie}=" + "A" * 43
        },
    )
    assert response.status_code == 303 and response.headers["location"] == "/"
    assert response.headers["cache-control"] == "no-store"
    assert response.headers["referrer-policy"] == "no-referrer"
    cookie = next(
        header
        for header in response.headers.get_list("set-cookie")
        if header.startswith(browser.config.session_cookie + "=")
    )
    for expected in ("HttpOnly", "SameSite=lax", "Path=/", "Max-Age=3600"):
        assert expected in cookie
    assert ("Secure" in cookie) == browser.config.production
    assert "Domain=" not in cookie
    assert all(
        not header.startswith(browser.config.binding_cookie + "=")
        for header in response.headers.get_list("set-cookie")
    )
    old = response.cookies.get(browser.config.session_cookie)
    assert isinstance(old, str) and old != "A" * 43
    first = browser.client.get("/api/users/me").json()
    assert first["email"] == EMAIL and first["name"] == "Example User"
    assert first["csrf_token"] != old
    assert browser.client.get(
        "/api/users", headers={"X-CSRF-Token": first["csrf_token"]}
    ).json() == [{"id": first["id"], "name": first["name"]}]

    with browser.database.begin() as session:
        assert session.get_one(AllowedAccount, EMAIL).bound_google_sub == SUBJECT
        assert session.get_one(LoginSession, token_hash(old)).token_hash != old
        assert session.get(OAuthState, token_hash(state)) is None

    new, second = browser.login()
    assert new != old and first["id"] == second["id"]
    assert first["csrf_token"] != second["csrf_token"]
    denied = browser.client.get(
        "/api/users/me", headers={"Cookie": f"{browser.config.session_cookie}={old}"}
    )
    assert denied.status_code == 401
    with browser.database.begin() as session:
        assert session.scalar(select(func.count()).select_from(User)) == 1
        assert session.scalar(select(func.count()).select_from(LoginSession)) == 1


@pytest.mark.parametrize(
    "failure",
    (
        "unlisted",
        "unverified",
        "missing-state",
        "wrong-state",
        "expired-state",
        "missing-cookie",
        "wrong-cookie",
        "nonce",
        "signature",
        "expired-token",
        "issuer",
        "audience",
        "multi-audience",
        "azp",
        "exchange",
        "jwks",
        "malformed-jwks",
        "missing-email",
        "whitespace-email",
        "no-code",
        "provider-error",
        "subject",
        "bad-email",
    ),
)
def test_google_rejects_invalid_attempts_without_sensitive_errors(
    browser: Browser, failure: str, caplog: pytest.LogCaptureFixture
) -> None:
    if failure != "unlisted":
        with browser.database.begin() as session:
            add_account(session, EMAIL)
    state, _ = browser.start()
    params = {"state": state, "code": "fixture-code"}
    headers: dict[str, str] = {}
    provider = browser.provider
    if failure == "missing-state":
        params.pop("state")
    elif failure == "wrong-state":
        params["state"] = "Z" * 43
    elif failure == "expired-state":
        with browser.database.begin() as session:
            session.execute(
                update(OAuthState).values(
                    expires_at=datetime.now(UTC) - timedelta(seconds=1)
                )
            )
    elif failure in ("missing-cookie", "wrong-cookie"):
        headers["Cookie"] = (
            ""
            if failure == "missing-cookie"
            else f"{browser.config.binding_cookie}={'Z' * 43}"
        )
    elif failure == "signature":
        provider.invalid_signature = True
    elif failure == "exchange":
        provider.exchange_failure = True
    elif failure == "jwks":
        provider.key_failure = True
    elif failure == "malformed-jwks":
        provider.malformed_keys = True
    elif failure == "no-code":
        params.pop("code")
    elif failure == "provider-error":
        params["error"] = "provider-sensitive"
    else:
        bad_claims: dict[str, dict[str, object]] = {
            "unverified": {"email_verified": False},
            "nonce": {"nonce": "unexpected"},
            "expired-token": {"exp": 0},
            "issuer": {"iss": "https://example.invalid"},
            "audience": {"aud": "another-client"},
            "multi-audience": {"aud": [CLIENT_ID, "another-client"]},
            "azp": {"azp": "another-client"},
            "subject": {"sub": ""},
            "bad-email": {"email": "invalid"},
            "missing-email": {"email": None},
            "whitespace-email": {"email": "u ser@example.test"},
        }
        provider.claims.update(bad_claims.get(failure, {}))
    response = browser.client.get("/api/auth/callback", params=params, headers=headers)
    assert response.status_code == 400
    assert response.json() == {
        "error": {
            "code": "login_failed",
            "message": "Google sign-in could not be completed. Start again.",
        }
    }
    assert "set-cookie" not in response.headers
    expected_stage = {
        "unlisted": "allowlist",
        "unverified": "verified_email",
        "missing-state": "state",
        "wrong-state": "state",
        "expired-state": "state",
        "missing-cookie": "browser_binding",
        "wrong-cookie": "browser_binding",
        "nonce": "nonce",
        "signature": "signature",
        "expired-token": "expiration",
        "issuer": "issuer",
        "audience": "audience",
        "exchange": "token_endpoint_response",
        "jwks": "jwks",
    }.get(failure)
    if expected_stage:
        assert f"stage={expected_stage} " in caplog.text
    if failure == "exchange":
        assert "internal_code=invalid_grant" in caplog.text
        assert "provider_status=400" in caplog.text
    for sensitive in (
        state,
        browser.provider.nonce,
        "fixture-code",
        "provider-sensitive",
    ):
        assert sensitive not in caplog.text
    if failure in (
        "missing-state",
        "wrong-state",
        "expired-state",
        "missing-cookie",
        "wrong-cookie",
        "no-code",
        "provider-error",
    ):
        assert provider.exchanges == 0
    with browser.database.begin() as session:
        assert session.scalar(select(func.count()).select_from(User)) == 0
        assert session.scalar(select(func.count()).select_from(LoginSession)) == 0


@pytest.mark.parametrize("first_succeeds", [True, False])
def test_callback_replay_is_rejected_even_after_exchange_error(
    browser: Browser, first_succeeds: bool
) -> None:
    with browser.database.begin() as session:
        add_account(session, EMAIL)
    state, binding = browser.start()
    browser.provider.exchange_failure = not first_succeeds
    params = {"state": state, "code": "fixture-code"}
    headers = {"Cookie": f"{browser.config.binding_cookie}={binding}"}
    assert browser.client.get(
        "/api/auth/callback", params=params, headers=headers
    ).status_code == (303 if first_succeeds else 400)
    assert (
        browser.client.get(
            "/api/auth/callback", params=params, headers=headers
        ).status_code
        == 400
    )
    assert browser.provider.exchanges == 1


def test_bound_identity_cannot_be_replaced_or_linked_to_another_email(
    browser: Browser,
) -> None:
    _, original = browser.login()
    with browser.database.begin() as session:
        add_account(session, "other@example.test")
    for claims in (
        {"sub": "new-subject"},
        {"sub": SUBJECT, "email": "other@example.test"},
    ):
        state, _ = browser.start()
        browser.provider.claims.update(claims)
        response = browser.client.get(
            "/api/auth/callback", params={"state": state, "code": "fixture-code"}
        )
        assert response.status_code == 400
    assert browser.client.get("/api/users/me").json() == original
    with browser.database.begin() as session:
        assert session.get_one(AllowedAccount, EMAIL).bound_google_sub == SUBJECT
        assert (
            session.get_one(AllowedAccount, "other@example.test").bound_google_sub
            is None
        )
        assert session.scalar(select(func.count()).select_from(User)) == 1


def test_unbound_allowlist_does_not_take_over_preexisting_user(
    browser: Browser,
) -> None:
    with browser.database.begin() as session:
        add_account(session, EMAIL)
        session.add(
            User(google_sub="existing-subject", email=EMAIL, name="From import")
        )
    state, _ = browser.start()
    assert (
        browser.client.get(
            "/api/auth/callback", params={"state": state, "code": "fixture-code"}
        ).status_code
        == 400
    )
    _, member = browser.login(subject="existing-subject")
    assert member["name"] == "From import"
    with browser.database.begin() as session:
        assert session.scalar(select(func.count()).select_from(User)) == 1


def test_revocation_removes_sessions_and_retains_task_relationships(
    browser: Browser,
) -> None:
    original, actor = browser.login()
    with browser.database.begin() as session:
        user = session.scalar(select(User).where(User.google_sub == SUBJECT))
        assert user is not None
        task_id = uuid4()
        TaskService(session, user.id).create(
            TaskCreate(id=task_id, title="Owned", assignee_id=user.id)
        )
    with browser.database.begin() as session:
        assert revoke_account(session, EMAIL.upper())
    assert browser.client.get("/api/tasks").status_code == 401
    denied = browser.start()[0]
    assert (
        browser.client.get(
            "/api/auth/callback", params={"state": denied, "code": "fixture-code"}
        ).status_code
        == 400
    )
    with browser.database.begin() as session:
        task = session.get_one(Task, task_id)
        assert str(task.author_id) == str(task.assignee_id) == actor["id"]
        assert session.get(LoginSession, token_hash(original)) is None
        add_account(session, EMAIL)
    assert browser.client.get("/api/users/me").status_code == 401
    browser.login()


def test_sessions_recheck_allowlist_and_cleanup_only_expired_records(
    browser: Browser,
) -> None:
    old, _ = browser.login()
    state, _ = browser.start()
    expired = datetime.now(UTC) - timedelta(seconds=1)
    with browser.database.begin() as session:
        session.get_one(AllowedAccount, EMAIL).enabled = False
    assert browser.client.get("/api/users/me").status_code == 401
    with browser.database.begin() as session:
        session.get_one(AllowedAccount, EMAIL).enabled = True
        session.get_one(LoginSession, token_hash(old)).expires_at = expired
        session.get_one(OAuthState, token_hash(state)).expires_at = expired
    assert browser.client.get("/api/users/me").status_code == 401
    browser.client.cookies.clear()
    new, _ = browser.login()
    active_state, _ = browser.start()
    with browser.database.begin() as session:
        assert cleanup(session) == (1, 1)
        assert session.get(LoginSession, token_hash(old)) is None
        assert session.get(OAuthState, token_hash(state)) is None
        assert session.get(LoginSession, token_hash(new)) is not None
        assert session.get(OAuthState, token_hash(active_state)) is not None


def test_csrf_and_logout_are_bound_to_current_session(browser: Browser) -> None:
    old, original = browser.login()
    browser.client.cookies.clear()
    token, actor = browser.login()
    assert old != token
    valid = {"Origin": browser.config.origin, "X-CSRF-Token": actor["csrf_token"]}
    attempts = (
        {"Origin": browser.config.origin},
        {**valid, "X-CSRF-Token": "invalid"},
        {**valid, "X-CSRF-Token": original["csrf_token"]},
        {**valid, "Origin": "https://cross-origin.invalid"},
        {"X-CSRF-Token": actor["csrf_token"]},
    )
    for headers in attempts:
        response = browser.client.post("/api/auth/logout", headers=headers)
        assert response.status_code == 403
        assert response.json()["error"]["code"] == "csrf_rejected"
        assert browser.client.get("/api/users/me").status_code == 200
    result = browser.client.post("/api/auth/logout", headers=valid)
    assert result.status_code == 204 and result.content == b""
    assert "set-cookie" not in result.headers
    replay = browser.client.post("/api/auth/logout", headers=valid)
    assert replay.status_code == 401 and "set-cookie" not in replay.headers
    assert (
        browser.client.get(
            "/api/users/me",
            headers={"Cookie": f"{browser.config.session_cookie}={token}"},
        ).status_code
        == 401
    )


@pytest.mark.parametrize(
    "mode,origin,redirect",
    [
        ("production", "http://127.0.0.1:8080", ""),
        ("development", "http://public.example.test", ""),
        ("production", "https://example.test/path", ""),
        ("production", "https://evil@example.test", ""),
        ("production", "https://example.test", "https://evil.test/api/auth/callback"),
        ("invalid", "https://example.test", ""),
    ],
)
def test_auth_configuration_rejects_insecure_or_mismatched_origins(
    monkeypatch: pytest.MonkeyPatch,
    mode: str,
    origin: str,
    redirect: str,
) -> None:
    monkeypatch.setenv("APP_ENV", mode)
    monkeypatch.setenv("PUBLIC_ORIGIN", origin)
    monkeypatch.setenv("GOOGLE_REDIRECT_URI", redirect)
    with pytest.raises(ValueError):
        AuthConfig.from_env()


def test_process_auth_throttle_has_a_bounded_budget() -> None:
    throttle = OAuthThrottle()
    throttle.check("start", 1)
    with pytest.raises(APIError) as failure:
        throttle.check("start", 0)
    assert failure.value.status == 429
    throttle.check("callback", 1)


def test_google_without_config_is_unavailable_without_revealing_secrets(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for key in ("GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"):
        monkeypatch.delenv(key, raising=False)
    with TestClient(app) as client:
        for path in ("/api/auth/google", "/api/auth/callback?state=not-valid"):
            response = client.get(path)
            assert response.status_code == 503
            assert response.json()["error"]["code"] == "login_unavailable"
            assert response.headers["cache-control"] == "no-store"


def test_concurrent_oauth_callback_consumes_state_before_provider_exchange(
    browser: Browser,
) -> None:
    with browser.database.begin() as session:
        add_account(session, EMAIL)
    state, binding = browser.start()
    enter, release = Event(), Event()
    browser.provider.exchange_entered = enter
    browser.provider.exchange_release = release

    def callback() -> int:
        reply = browser.client.get(
            "/api/auth/callback",
            params={"state": state, "code": "fixture-code"},
            headers={"Cookie": f"{browser.config.binding_cookie}={binding}"},
        )
        return reply.status_code

    with ThreadPoolExecutor(max_workers=1) as executor:
        future = executor.submit(callback)
        try:
            assert enter.wait(timeout=5)
            assert callback() == 400
            assert browser.provider.exchanges == 1
        finally:
            release.set()
        assert future.result(timeout=5) == 303


@pytest.mark.parametrize("lifetime", ["0", "2592001", "nonnumeric"])
def test_configuration_rejects_invalid_session_lifetime(
    monkeypatch: pytest.MonkeyPatch,
    lifetime: str,
) -> None:
    monkeypatch.setenv("SESSION_LIFETIME_SECONDS", lifetime)
    with pytest.raises(ValueError):
        AuthConfig.from_env()


def test_read_requests_do_not_renew_sessions(browser: Browser) -> None:
    token, profile = browser.login()
    hashed = token_hash(token)
    with browser.database.begin() as session:
        row = session.get_one(LoginSession, hashed)
        before = (row.created_at, row.expires_at)
    for path in ("/api/users/me", "/api/users", "/api/tasks"):
        response = browser.client.get(
            path,
            headers={}
            if path.endswith("/me")
            else {"X-CSRF-Token": profile["csrf_token"]},
        )
        assert response.status_code == 200
        assert response.headers["cache-control"] == "no-store"
        assert "set-cookie" not in response.headers
    with browser.database.begin() as session:
        row = session.get_one(LoginSession, hashed)
        assert (row.created_at, row.expires_at) == before


def test_existing_subject_with_different_email_is_not_automatically_linked(
    browser: Browser,
) -> None:
    with browser.database.begin() as session:
        add_account(session, EMAIL)
        session.add(
            User(google_sub=SUBJECT, email="original@example.test", name="Original")
        )
    state, _ = browser.start()
    reply = browser.client.get(
        "/api/auth/callback", params={"state": state, "code": "fixture-code"}
    )
    assert reply.status_code == 400
    with browser.database.begin() as session:
        assert session.get_one(AllowedAccount, EMAIL).bound_google_sub is None
        assert session.scalar(select(User.email)) == "original@example.test"


def test_missing_google_display_name_uses_the_normalized_email(
    browser: Browser,
) -> None:
    browser.provider.claims["name"] = None
    _, profile = browser.login()
    assert profile["name"] == EMAIL


def test_session_insert_failure_rolls_back_admission(browser: Browser) -> None:
    with browser.database.begin() as session:
        add_account(session, EMAIL)
        session.execute(text("ALTER TABLE sessions ADD CHECK (false)"))
    state, _ = browser.start()
    reply = browser.client.get(
        "/api/auth/callback", params={"state": state, "code": "fixture-code"}
    )
    assert (
        reply.status_code == 500 and reply.json()["error"]["code"] == "internal_error"
    )
    assert "set-cookie" not in reply.headers
    with browser.database.begin() as session:
        assert session.get_one(AllowedAccount, EMAIL).bound_google_sub is None
        assert session.scalar(select(func.count()).select_from(User)) == 0
        assert session.get(OAuthState, token_hash(state)) is None


def test_unexpected_provider_failure_is_sanitized(
    browser: Browser,
    caplog: pytest.LogCaptureFixture,
) -> None:
    state, _ = browser.start()
    browser.provider.unexpected_failure = True
    response = browser.client.get(
        "/api/auth/callback", params={"state": state, "code": "fixture-code"}
    )
    assert response.status_code == 500
    assert response.json()["error"]["code"] == "internal_error"
    assert "synthetic-private-provider-detail" not in response.text + caplog.text


def test_operator_can_revoke_an_unbound_account_and_report_missing_account(
    browser: Browser,
) -> None:
    with browser.database.begin() as session:
        assert not revoke_account(session, EMAIL)
        add_account(session, EMAIL)
        assert revoke_account(session, EMAIL)
    with browser.database.begin() as session:
        account = session.get_one(AllowedAccount, EMAIL)
        assert not account.enabled and account.bound_google_sub is None
    state, _ = browser.start()
    assert (
        browser.client.get(
            "/api/auth/callback", params={"state": state, "code": "fixture-code"}
        ).status_code
        == 400
    )


def test_concurrent_first_bindings_for_same_subject_allow_exactly_one(
    browser: Browser,
) -> None:
    addresses = (EMAIL, "second@example.test")
    with browser.database.begin() as session:
        for address in addresses:
            add_account(session, address)

    def bind(address: str) -> str | None:
        try:
            return issue_session(
                browser.database,
                GoogleIdentity(SUBJECT, address, address),
                None,
                3600,
            )
        except APIError as error:
            assert error.code == "login_failed"
            return None

    with ThreadPoolExecutor(max_workers=2) as executor:
        with browser.database.begin() as observer:
            lock_admission(observer, exclusive=True)
            futures = [
                queue_peer(
                    executor,
                    observer,
                    partial(bind, address),
                    "%pg_advisory_xact_lock(%",
                    index,
                )
                for index, address in enumerate(addresses, 1)
            ]
        results = [future.result(timeout=10) for future in futures]

    assert sum(token is not None for token in results) == 1
    with browser.database.begin() as session:
        active = list(
            session.scalars(
                select(AllowedAccount).where(AllowedAccount.bound_google_sub == SUBJECT)
            )
        )
        assert len(active) == 1 and active[0].email in addresses
        assert session.scalar(select(User.email)) == active[0].email
        assert session.scalar(select(func.count()).select_from(LoginSession)) == 1


def test_corrupt_pkce_verifier_fails_before_exchange_without_logging_it(
    browser: Browser, caplog: pytest.LogCaptureFixture
) -> None:
    state, binding = browser.start()
    with browser.database.begin() as session:
        session.get_one(
            OAuthState, token_hash(state)
        ).verifier = "synthetic-private-verifier"
    reply = browser.client.get(
        "/api/auth/callback", params={"state": state, "code": "fixture-code"}
    )
    assert reply.status_code == 400 and reply.json()["error"]["code"] == "login_failed"
    assert browser.provider.exchanges == 0
    assert "stage=pkce_verifier internal_code=invalid_stored_verifier" in caplog.text
    for sensitive in (state, binding, "fixture-code", "synthetic-private-verifier"):
        assert sensitive not in caplog.text
