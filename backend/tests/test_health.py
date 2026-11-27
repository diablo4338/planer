import pytest
from fastapi.testclient import TestClient
from sqlalchemy.exc import OperationalError

from app.main import app


def test_health_reports_database_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    for key in ("USER", "PASSWORD", "HOST", "DB"):
        monkeypatch.setenv(f"POSTGRES_{key}", "unused")

    def fail_connection() -> None:
        raise OperationalError(None, None, RuntimeError("database unavailable"))

    with TestClient(app) as client:
        monkeypatch.setattr(app.state.engine, "connect", fail_connection)
        response = client.get("/api/health")

    assert response.status_code == 503
    assert response.json() == {"status": "unavailable"}
    assert response.headers["cache-control"] == "no-store"
