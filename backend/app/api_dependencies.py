from collections.abc import Iterator
from dataclasses import dataclass
from typing import Annotated, cast

from fastapi import Depends, Header, Request, Security
from fastapi.security import APIKeyCookie
from sqlalchemy.orm import Session, sessionmaker

from app.auth_config import AuthConfig
from app.auth_service import Principal, authenticate, verify_csrf, verify_read_binding

cookie_scheme = APIKeyCookie(
    name="__Host-session",
    scheme_name="SessionCookie",
    description="HttpOnly production session. Development uses family_plan_session.",
    auto_error=False,
)


def settings(request: Request) -> AuthConfig:
    return cast(AuthConfig, request.app.state.auth_config)


def database(request: Request) -> sessionmaker[Session]:
    return cast(sessionmaker[Session], request.app.state.database)


Cookie = Annotated[str | None, Security(cookie_scheme)]
SessionBinding = Annotated[
    str | None,
    Header(
        alias="X-CSRF-Token",
        description="Required session binding from GET /api/users/me.",
    ),
]
RequestOrigin = Annotated[
    str | None,
    Header(alias="Origin", description="Required. Exact application origin."),
]


@dataclass(frozen=True)
class AuthorizedRequest:
    session: Session
    principal: Principal


def signed_in(request: Request, _cookie: Cookie) -> Iterator[AuthorizedRequest]:
    with database(request).begin() as session:
        principal = authenticate(
            session, request.cookies.get(settings(request).session_cookie)
        )
        yield AuthorizedRequest(session, principal)


# Function scope commits before the response can be sent, including on writes.
Bootstrap = Annotated[AuthorizedRequest, Depends(signed_in, scope="function")]


def verified_read(
    access: Bootstrap, csrf_token: SessionBinding = None
) -> AuthorizedRequest:
    verify_read_binding(access.principal, csrf_token)
    return access


def verified_write(
    request: Request,
    access: Bootstrap,
    csrf_token: SessionBinding = None,
    origin: RequestOrigin = None,
) -> AuthorizedRequest:
    verify_csrf(access.principal, origin, csrf_token, settings(request).origin)
    return access


Reader = Annotated[AuthorizedRequest, Depends(verified_read)]
Writer = Annotated[AuthorizedRequest, Depends(verified_write)]
