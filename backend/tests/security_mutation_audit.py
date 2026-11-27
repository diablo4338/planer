"""Targeted security mutants applied only inside the existing isolated runner."""

import sys
from pathlib import Path

from tests.mutation_audit import Mutant, main

AUTH = "app/auth_service.py"
GOOGLE = "app/google_oidc.py"
ROUTES = "app/task_routes.py"
AUTH_REQUEST = "app/api_dependencies.py"
REJECT = (
    "tests/test_auth.py::test_google_rejects_invalid_attempts_without_sensitive_errors"
)
RECHECK = (
    "tests/test_auth.py::"
    "test_sessions_recheck_allowlist_and_cleanup_only_expired_records"
)
CSRF = "tests/test_auth.py::test_csrf_and_logout_are_bound_to_current_session"
COMBINED = "tests/test_api.py::test_http_combined_updates_and_immutable_fields"
COMMIT = "tests/test_api.py::test_http_commit_failure_rolls_back_and_sanitizes_error"

SECURITY = (
    Mutant(
        "admit-unlisted-account",
        "    if account is None:\n"
        '        raise invalid_login("allowlist", "account_not_listed")',
        "    if account is None:\n"
        "        account = AllowedAccount(email=identity.email, enabled=True)\n"
        "        session.add(account)",
        (f"{REJECT}[unlisted]",),
        AUTH,
    ),
    Mutant(
        "accept-unverified-email",
        '            if claims.get("email_verified") is not True:\n'
        '                raise invalid_login("verified_email", "email_unverified")\n',
        "",
        (f"{REJECT}[unverified]",),
        GOOGLE,
    ),
    Mutant(
        "omit-state-match",
        "                OAuthState.state_hash == hashed_state,\n",
        "",
        (f"{REJECT}[wrong-state]",),
        AUTH,
    ),
    Mutant(
        "skip-nonce-validation",
        '            token_nonce = claims.get("nonce")\n'
        "            if not isinstance(token_nonce, str) or not compare_digest(\n"
        "                token_nonce.encode(), nonce.encode()\n"
        "            ):\n"
        '                raise invalid_login("nonce", "nonce_mismatch")\n',
        "",
        (f"{REJECT}[nonce]",),
        GOOGLE,
    ),
    Mutant(
        "ignore-session-expiry",
        "            LoginSession.expires_at > func.clock_timestamp(),\n",
        "",
        (RECHECK,),
        AUTH,
    ),
    Mutant(
        "ignore-current-admission",
        "            AllowedAccount.enabled.is_(True),\n",
        "",
        (RECHECK,),
        AUTH,
    ),
    Mutant(
        "disable-csrf",
        '        raise APIError(403, "csrf_rejected", '
        '"The request could not be verified.")',
        "        return",
        (CSRF,),
        AUTH,
    ),
    Mutant(
        "trust-client-actor-header",
        "    verify_csrf(access.principal, origin, csrf_token,"
        " settings(request).origin)\n",
        "    from dataclasses import replace\n"
        "    from uuid import UUID\n"
        "    verify_csrf(access.principal, origin, csrf_token,"
        " settings(request).origin)\n"
        '    if "X-Actor-Id" in request.headers:\n'
        '        actor = UUID(request.headers["X-Actor-Id"])\n'
        "        access = replace(access, "
        "principal=replace(access.principal, id=actor))\n",
        (COMBINED,),
        AUTH_REQUEST,
    ),
    Mutant(
        "elevate-patch-to-effective-owner",
        "service.update(task_id, body.expected_version, patch)",
        "TaskService(service.session, service.get(task_id).assignee_id or "
        "service.get(task_id).author_id).update(task_id, body.expected_version, patch)",
        (COMBINED,),
        ROUTES,
    ),
    Mutant(
        "return-success-on-commit-error",
        "    with database(request).begin() as session:\n"
        "        principal = authenticate(\n"
        "            session, request.cookies.get(settings(request).session_cookie)\n"
        "        )\n"
        "        yield AuthorizedRequest(session, principal)",
        "    from sqlalchemy.exc import DBAPIError\n"
        "    try:\n"
        "        with database(request).begin() as session:\n"
        "            principal = authenticate(\n"
        "                session, "
        "request.cookies.get(settings(request).session_cookie)\n"
        "            )\n"
        "            yield AuthorizedRequest(session, principal)\n"
        "    except DBAPIError:\n"
        "        pass",
        (COMMIT,),
        AUTH_REQUEST,
    ),
)


if __name__ == "__main__":
    sys.exit(main(Path(sys.argv[1]), SECURITY))
