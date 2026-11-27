"""Verify Stage 6.1 transaction and session boundary invariants in a temporary copy."""

import sys
from pathlib import Path

from tests.mutation_audit import Mutant, main

AUTH = "app/auth_service.py"
DEPS = "app/api_dependencies.py"
ORDER = "tests/test_revocation_characterization.py"
BINDING = "tests/test_session_binding.py"
KEEP_LOCKS = (ORDER, "-k", "orders_every and status and False")
READS = (f"{BINDING}::test_workspace_endpoints_require_the_exact_initiating_session",)

SESSION_SECURITY = (
    Mutant(
        "skip-actor-admission-recheck",
        "            AllowedAccount.enabled.is_(True),\n",
        "",
        (f"{BINDING}::test_disabled_account_cannot_use_an_existing_session_row",),
        AUTH,
    ),
    Mutant(
        "omit-actor-admission-synchronization",
        "    lock_admission(session)\n",
        "",
        KEEP_LOCKS,
        AUTH,
    ),
    Mutant(
        "skip-session-validity-after-lock",
        "            LoginSession.expires_at > func.clock_timestamp(),\n",
        "",
        (f"{ORDER}::test_expiry_is_checked_after_session_row_lock_wait",),
        AUTH,
    ),
    Mutant(
        "omit-shared-session-row-lock",
        "        .with_for_update(read=not for_logout)\n",
        "        .with_for_update() if for_logout "
        "else select(LoginSession.token_hash)"
        ".where(LoginSession.token_hash == hashed)\n",
        (ORDER, "-k", "orders_with_protected and logout and False"),
        AUTH,
    ),
    Mutant(
        "release-authorization-and-reuse-principal",
        "        yield AuthorizedRequest(session, principal)",
        '        session.connection().exec_driver_sql("COMMIT")\n'
        "        yield AuthorizedRequest(session, principal)",
        KEEP_LOCKS,
        DEPS,
    ),
    Mutant(
        "omit-read-session-binding",
        "    verify_read_binding(access.principal, csrf_token)\n",
        "",
        READS,
        DEPS,
    ),
    Mutant(
        "accept-binding-from-another-session",
        "    if token is None or not compare_digest(\n"
        "        token.encode(), principal.csrf_token.encode()\n"
        "    ):\n",
        "    if token is None or len(token) != len(principal.csrf_token):\n",
        READS,
        AUTH,
    ),
    Mutant(
        "clear-session-cookie-in-logout-response",
        "    return Response(status_code=204)",
        "    response = Response(status_code=204)\n"
        "    response.delete_cookie(config.session_cookie)\n"
        "    return response",
        ("tests/test_auth.py::test_csrf_and_logout_are_bound_to_current_session",),
        "app/auth_routes.py",
    ),
)

if __name__ == "__main__":
    sys.exit(main(Path(sys.argv[1]), SESSION_SECURITY))
