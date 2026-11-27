from threading import Lock
from time import monotonic
from typing import Annotated, cast
from uuid import UUID

from fastapi import APIRouter, Query, Request, Response
from fastapi.responses import RedirectResponse
from pydantic import BaseModel, ConfigDict
from sqlalchemy import func, select

from app.api_dependencies import (
    Bootstrap,
    Cookie,
    Reader,
    RequestOrigin,
    SessionBinding,
    database,
    settings,
)
from app.api_errors import APIError, errors
from app.auth_config import STATE_SECONDS
from app.auth_models import AllowedAccount
from app.auth_service import (
    authenticate,
    consume_authorization,
    end_session,
    issue_session,
    start_authorization,
    verify_csrf,
)
from app.google_oidc import GoogleProvider, invalid_login
from app.models import User

router = APIRouter(prefix="/api")
OAUTH_HEADERS = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"}


class OAuthThrottle:
    """Bounded, per-process budgets. No client address or header is trusted."""

    def __init__(self) -> None:
        self.lock = Lock()
        self.window = 0
        self.counts: dict[str, int] = {}

    def check(self, endpoint: str, limit: int) -> None:
        window = int(monotonic() // 60)
        with self.lock:
            if window != self.window:
                self.window = window
                self.counts.clear()
            requests = self.counts.get(endpoint, 0)
            if requests >= limit:
                raise APIError(
                    429, "rate_limited", "Too many sign-in attempts. Try again shortly."
                )
            self.counts[endpoint] = requests + 1


class UserBrief(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    name: str


class CurrentUser(UserBrief):
    email: str
    avatar_url: str | None
    csrf_token: str


def provider(request: Request) -> GoogleProvider:
    config = settings(request)
    if not config.client_id or not config.client_secret:
        raise APIError(503, "login_unavailable", "Google sign-in is not configured.")
    return cast(GoogleProvider, request.app.state.google)


def throttle(request: Request, endpoint: str, limit: int) -> None:
    limiter: OAuthThrottle = request.app.state.oauth_throttle
    limiter.check(endpoint, limit)


@router.get(
    "/auth/google",
    operation_id="beginGoogleLogin",
    tags=["oauth"],
    response_class=RedirectResponse,
    status_code=303,
    responses=errors(429, 503),
)
def begin_google(request: Request) -> RedirectResponse:
    google = provider(request)
    throttle(request, "begin", 60)
    attempt = start_authorization(database(request))
    response = RedirectResponse(
        google.authorization_url(attempt.state, attempt.nonce, attempt.verifier),
        status_code=303,
        headers=OAUTH_HEADERS,
    )
    config = settings(request)
    response.set_cookie(
        config.binding_cookie,
        attempt.binding,
        max_age=STATE_SECONDS,
        httponly=True,
        samesite="lax",
        secure=config.production,
        path="/",
    )
    return response


@router.get(
    "/auth/callback",
    operation_id="completeGoogleLogin",
    tags=["oauth"],
    response_class=RedirectResponse,
    status_code=303,
    responses=errors(400, 422, 429, 503),
)
def complete_google(
    request: Request,
    state: Annotated[str | None, Query(max_length=128)] = None,
    code: Annotated[str | None, Query(max_length=4096)] = None,
    error: Annotated[str | None, Query(max_length=128)] = None,
) -> RedirectResponse:
    google = provider(request)
    throttle(request, "callback", 120)
    config = settings(request)
    db = database(request)
    nonce, verifier = consume_authorization(
        db, state, request.cookies.get(config.binding_cookie)
    )
    if not code or error is not None:
        raise invalid_login("callback_parameters", "missing_code_or_provider_denial")
    identity = google.exchange(code, nonce, verifier)
    token = issue_session(
        db, identity, request.cookies.get(config.session_cookie), config.session_seconds
    )
    result = RedirectResponse("/", status_code=303, headers=OAUTH_HEADERS)
    result.set_cookie(
        config.session_cookie,
        token,
        max_age=config.session_seconds,
        httponly=True,
        samesite="lax",
        secure=config.production,
        path="/",
    )
    return result


@router.post(
    "/auth/logout",
    operation_id="logout",
    tags=["auth"],
    status_code=204,
    responses=errors(401, 403, 409, 422),
)
def logout(
    request: Request,
    _cookie: Cookie,
    csrf_token: SessionBinding = None,
    origin: RequestOrigin = None,
) -> Response:
    config = settings(request)
    with database(request).begin() as session:
        principal = authenticate(
            session, request.cookies.get(config.session_cookie), for_logout=True
        )
        verify_csrf(principal, origin, csrf_token, config.origin)
        end_session(session, principal)
    # A delayed HTTP response must not clear a cookie set by a newer login.
    return Response(status_code=204)


@router.get(
    "/users/me", operation_id="getCurrentUser", tags=["users"], responses=errors(401)
)
def me(access: Bootstrap) -> CurrentUser:
    return CurrentUser.model_validate(access.principal)


@router.get(
    "/users",
    operation_id="listAssignableUsers",
    tags=["users"],
    responses=errors(401, 403),
)
def users(access: Reader) -> list[UserBrief]:
    return [
        UserBrief.model_validate(user)
        for user in access.session.scalars(
            select(User)
            .join(AllowedAccount, AllowedAccount.bound_google_sub == User.google_sub)
            .where(AllowedAccount.enabled.is_(True))
            .order_by(func.lower(User.name), User.id)
        )
    ]
