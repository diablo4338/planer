"""Run via stdin in the synthetic Stage 6.4 production backend container."""

import json
import os
import subprocess
import sys
from time import monotonic

from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

from app.auth_service import issue_session, lock_admission
from app.database import database_url
from app.google_oidc import GoogleIdentity

assert os.environ["POSTGRES_DB"] == "stage64prod"
assert os.environ["GOOGLE_CLIENT_ID"] == "synthetic-id"
email = "operator-timeout@example.test"
engine = create_engine(database_url(), hide_parameters=True)


def operator(*args):
    return subprocess.run(
        [sys.executable, "-m", "app.manage_accounts", *args],
        env={**os.environ, "OPERATOR_DB_TIMEOUT_SECONDS": "1"},
        text=True,
        capture_output=True,
        timeout=7,
    )


try:
    assert operator("add", email).returncode == 0
    with Session(engine) as holder, holder.begin():
        lock_admission(holder)
        for action in [("revoke", email), ("cleanup",)]:
            start = monotonic()
            failure = operator(*action)
            assert failure.returncode == 1
            assert "Retry after the blocking transaction ends" in failure.stderr
            assert not failure.stdout
            assert 0.8 < monotonic() - start < 7
        assert f"{email} enabled unbound" in operator("list").stdout
        print("Contended operator commands timed out with sanitized diagnostics.", file=sys.stderr)
    assert operator("revoke", email).returncode == 0
    assert f"{email} revoked unbound" in operator("list").stdout
    assert operator("cleanup").returncode == 0
    print("Operator retries succeeded after lock release.", file=sys.stderr)

    fixture_email = "production-smoke@example.test"
    assert operator("add", fixture_email).returncode == 0
    token = issue_session(
        sessionmaker(engine),
        GoogleIdentity("production-smoke", fixture_email, "Production Smoke"),
        None,
        600,
    )
    print(json.dumps({"session": token}))
finally:
    engine.dispose()
