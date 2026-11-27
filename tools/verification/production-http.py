"""Exercise the production reverse proxy against an isolated synthetic stack."""

import argparse
import http.client
import json
import os
import re
from urllib.parse import parse_qs, urlsplit


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("port", type=int)
    parser.add_argument("--persisted", action="store_true")
    args = parser.parse_args()
    host = "planer.smart-watering.org"

    def request(method, path, body=None, headers=None, *, chunked=False):
        connection = http.client.HTTPConnection("127.0.0.1", args.port, timeout=8)
        try:
            connection.request(
                method, path, body, {"Host": host, **(headers or {})},
                encode_chunked=chunked,
            )
            response = connection.getresponse()
            return response.status, response.headers, response.read()
        finally:
            connection.close()

    status, headers, spa = request("GET", "/some/ui/route")
    assert status == 200
    assert headers["Cache-Control"] == "no-cache"
    assert headers["Referrer-Policy"] == "no-referrer"
    assert "frame-ancestors 'none'" in headers["Content-Security-Policy"]
    assert headers["Strict-Transport-Security"] == "max-age=31536000"
    asset = re.search(rb'src="(/assets/[^"]+)"', spa)
    assert asset
    status, headers, _ = request("GET", asset[1].decode())
    assert status == 200 and "immutable" in headers["Cache-Control"]
    assert request("GET", "/assets/nonexistent.js")[0] == 404
    assert request("GET", "/", headers={"Host": "wrong.example.test"})[0] == 421
    assert request("GET", "/api/health")[0] == 200
    assert request("GET", "/api/openapi.json")[0] == 404
    status, headers, _ = request("GET", "/api/auth/google")
    assert status == 303 and headers["Cache-Control"] == "no-store"
    callback = parse_qs(urlsplit(headers["Location"]).query)["redirect_uri"]
    assert callback == [f"https://{host}/api/auth/callback"]
    binding_cookie = headers["Set-Cookie"]
    assert binding_cookie.startswith("__Host-oauth-binding=")
    assert all(
        flag in binding_cookie.lower() for flag in ("; secure", "; httponly", "; samesite=lax")
    )
    assert request(
        "GET", "/api/auth/callback?state=invalid&code=stage64-synthetic-callback-code",
    )[0] == 400
    status, headers, _ = request("GET", "/api/tasks")
    assert status == 401 and headers["Cache-Control"] == "no-store"
    assert request("GET", "/", headers={"X-Oversize": "x" * 30000})[0] == 431

    oversized = b" " * (512 * 1024 + 1)
    assert request("POST", "/api/tasks", oversized)[0] == 413
    status, _, _ = request("POST", "/api/tasks", iter([oversized]), chunked=True)
    assert status == 413, f"Unexpected chunked request status: {status}"

    token = os.environ.get("FAMILY_PLAN_SMOKE_SESSION")
    if token:
        cookie = {"Cookie": f"__Host-session={token}"}
        status, _, data = request("GET", "/api/users/me", headers=cookie)
        assert status == 200
        authenticated = {
            **cookie,
            "Origin": f"https://{host}",
            "X-CSRF-Token": json.loads(data)["csrf_token"],
            "Content-Type": "application/json",
        }
        task_id = "40000000-0000-4000-8000-000000000064"
        task_path = f"/api/tasks/{task_id}"
        # JSON escaping for supplementary-plane text is the largest valid encoding.
        fields = {
            "description": chr(0x1F30D) * 20000,
            "event_description": chr(0x1F30D) * 20000,
            "event_date": "2026-11-27",
        }
        assert request("GET", "/api/tasks", headers=cookie)[0] == 403
        if not args.persisted:
            assert request(
                "POST", "/api/tasks", json.dumps({"id": task_id, "title": "Wrong origin"}),
                {**authenticated, "Origin": "https://wrong.example.test"},
            )[0] == 403
            status, _, _ = request(
                "POST", "/api/tasks",
                json.dumps({"id": task_id, "title": "Maximum size", **fields}),
                authenticated,
            )
            assert status == 200, f"Maximum-size create returned {status}"
            status, _, _ = request(
                "PATCH", task_path, json.dumps({"expected_version": 1, **fields}),
                authenticated,
            )
            assert status == 200, f"Maximum-size edit returned {status}"
        status, _, result = request("GET", task_path, headers=authenticated)
        assert status == 200 and json.loads(result)["description"] == fields["description"]
        assert request(
            "GET", "/api/events?scope=my&from=2026-11-27&to=2026-11-28",
            headers=authenticated,
        )[0] == 200
        print("Authenticated maximum-size task and calendar checks passed.")
    elif args.persisted:
        parser.error("--persisted requires the synthetic session")
    print("Production SPA, header, host, cache, health, authentication and size checks passed.")


if __name__ == "__main__":
    main()
