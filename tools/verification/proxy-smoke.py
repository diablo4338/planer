"""Exercise the Stage 2 API through the dedicated loopback Caddy listener."""
import json
import os
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
from uuid import uuid4


class NoExternalRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


opener = build_opener(NoExternalRedirect())
origin = "http://127.0.0.1:8081"
cookie = {"Cookie": "family_plan_session=" + os.environ["STAGE2_PROXY_TOKEN"]}


def request(path, headers=None, method="GET", body=None):
    options = headers or {}
    if body is not None:
        options = options | {"Content-Type": "application/json"}
    payload = json.dumps(body).encode() if body is not None else None
    req = Request(origin + path, payload, options, method=method)
    try:
        response = opener.open(req, timeout=8)
    except HTTPError as error:
        response = error
    with response:
        return response.status, response.headers, response.read()


assert request("/")[0] == 200
assert json.loads(request("/api/health")[2]) == {"status": "ok"}
assert request("/api/users/me")[0] == 401
start, headers, _ = request("/api/auth/google")
location = urlsplit(headers["location"])
assert start == 303 and location.netloc == "accounts.google.com"
query = parse_qs(location.query)
assert query["redirect_uri"] == [origin + "/api/auth/callback"]
assert query["code_challenge_method"] == ["S256"]
assert request("/api/auth/callback?code=stage2-synthetic-callback-code")[0] == 400
status, headers, payload = request("/api/users/me", cookie)
assert status == 200 and headers["Cache-Control"] == "no-store"
me = json.loads(payload)
assert me["email"] == "proxy@example.test"
auth = cookie | {"Origin": origin, "X-CSRF-Token": me["csrf_token"]}
task_id = str(uuid4())
assert request("/api/tasks", cookie, "POST", {"id": task_id, "title": "Proxy check"})[0] == 403
assert request("/api/tasks", auth, "POST", {"id": task_id, "title": "Proxy check"})[0] == 200
assert json.loads(request("/api/tasks/" + task_id, auth)[2])["author_id"] == me["id"]
assert request("/api/events?scope=all&from=2026-10-25&to=2026-10-26", auth)[0] == 200
status, headers, data = request("/api/tasks", cookie)
assert status == 403 and headers["Cache-Control"] == "no-store"
assert json.loads(data)["error"]["code"] == "session_binding_mismatch"
status, headers, _ = request("/api/auth/logout", auth, "POST")
assert status == 204 and "set-cookie" not in headers
assert request("/api/users/me", cookie)[0] == 401
print("Caddy smoke passed: frontend, health, OAuth redirect and error, session, CSRF, tasks, calendar, logout")
