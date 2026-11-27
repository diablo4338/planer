import re
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from hmac import compare_digest, digest
from secrets import token_urlsafe
from uuid import UUID

from sqlalchemy import delete, func, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, sessionmaker

from app.api_errors import APIError
from app.auth_config import STATE_SECONDS
from app.auth_models import AllowedAccount, LoginSession, OAuthState
from app.google_oidc import GoogleIdentity, invalid_login, normalize_email
from app.models import User
from app.oauth_diagnostics import database_stage

OPAQUE_TOKEN = re.compile(r"[A-Za-z0-9_-]{43}")
ADMISSION_LOCK_KEY = 0x46414D41555448


def lock_admission(session: Session, *, exclusive: bool = False) -> None:
    lock = (
        func.pg_advisory_xact_lock if exclusive else func.pg_advisory_xact_lock_shared
    )
    session.execute(select(lock(ADMISSION_LOCK_KEY)))


def token_hash(token: str) -> str:
    return sha256(token.encode()).hexdigest()


def valid_token(token: str | None) -> bool:
    return token is not None and OPAQUE_TOKEN.fullmatch(token) is not None


def expiry(seconds: int) -> datetime:
    return datetime.now(UTC) + timedelta(seconds=seconds)


@dataclass(frozen=True)
class Authorization:
    state: str
    binding: str
    nonce: str
    verifier: str


@dataclass(frozen=True)
class Principal:
    id: UUID
    name: str
    email: str
    avatar_url: str | None
    token_hash: str
    csrf_token: str


def start_authorization(database: sessionmaker[Session]) -> Authorization:
    attempt = Authorization(
        token_urlsafe(32), token_urlsafe(32), token_urlsafe(32), token_urlsafe(48)
    )
    with database.begin() as session:
        session.add(
            OAuthState(
                state_hash=token_hash(attempt.state),
                binding_hash=token_hash(attempt.binding),
                nonce=attempt.nonce,
                verifier=attempt.verifier,
                expires_at=expiry(STATE_SECONDS),
            )
        )
    return attempt


def consume_authorization(
    database: sessionmaker[Session], state: str | None, binding: str | None
) -> tuple[str, str]:
    if state is None or not valid_token(state):
        raise invalid_login("state", "missing_or_invalid_state")
    if binding is None or not valid_token(binding):
        raise invalid_login("browser_binding", "missing_or_invalid_cookie")
    hashed_state = token_hash(state)
    hashed_binding = token_hash(binding)
    with database_stage("state_transaction"), database.begin() as session:
        row = session.execute(
            delete(OAuthState)
            .where(
                OAuthState.state_hash == hashed_state,
                OAuthState.binding_hash == hashed_binding,
                OAuthState.expires_at > func.clock_timestamp(),
            )
            .returning(OAuthState.nonce, OAuthState.verifier)
        ).one_or_none()
        if row is None:
            status = session.execute(
                select(
                    OAuthState.binding_hash == hashed_binding,
                    OAuthState.expires_at > func.clock_timestamp(),
                ).where(OAuthState.state_hash == hashed_state)
            ).one_or_none()
            if status is None:
                raise invalid_login("state", "unknown_or_consumed_state")
            matches, unexpired = status
            if not matches:
                raise invalid_login("browser_binding", "binding_mismatch")
            if not unexpired:
                raise invalid_login("state", "expired_state")
            raise invalid_login("state", "state_not_consumed")
    if not re.fullmatch(r"[A-Za-z0-9._~-]{43,128}", row.verifier):
        raise invalid_login("pkce_verifier", "invalid_stored_verifier")
    return row.nonce, row.verifier


def _admit(session: Session, identity: GoogleIdentity) -> User:
    account = session.scalar(
        select(AllowedAccount)
        .where(AllowedAccount.email == identity.email)
        .with_for_update()
    )
    if account is None:
        raise invalid_login("allowlist", "account_not_listed")
    if not account.enabled:
        raise invalid_login("allowlist", "account_revoked")
    if account.bound_google_sub not in (None, identity.subject):
        raise invalid_login("identity_binding", "identity_conflict")
    if account.bound_google_sub is None:
        if (
            session.scalar(
                select(AllowedAccount.email).where(
                    AllowedAccount.bound_google_sub == identity.subject
                )
            )
            is not None
        ):
            raise invalid_login("identity_binding", "identity_conflict")
        if (
            session.scalar(
                select(User.id)
                .where(
                    func.lower(func.btrim(User.email)) == identity.email,
                    User.google_sub != identity.subject,
                )
                .limit(1)
            )
            is not None
        ):
            raise invalid_login("identity_binding", "identity_conflict")

    user = session.scalar(select(User).where(User.google_sub == identity.subject))
    new_user = user is None
    if user is None:
        user = User(
            google_sub=identity.subject, email=identity.email, name=identity.name
        )
        session.add(user)
    elif normalize_email(user.email) != identity.email:
        raise invalid_login("identity_binding", "identity_conflict")
    account.bound_google_sub = identity.subject
    with database_stage("user_creation" if new_user else "identity_binding"):
        session.flush()
    return user


def issue_session(
    database: sessionmaker[Session],
    identity: GoogleIdentity,
    old_token: str | None,
    lifetime: int,
) -> str:
    token = token_urlsafe(32)
    try:
        with database() as session:
            with database_stage("admission_and_user_creation"):
                lock_admission(session, exclusive=True)
                user = _admit(session, identity)
            if old_token is not None and valid_token(old_token):
                session.execute(
                    delete(LoginSession).where(
                        LoginSession.token_hash == token_hash(old_token)
                    )
                )
            session.add(
                LoginSession(
                    token_hash=token_hash(token),
                    user_id=user.id,
                    expires_at=expiry(lifetime),
                )
            )
            with database_stage("session_creation"):
                session.flush()
            with database_stage("session_commit"):
                session.commit()
    except IntegrityError as exc:
        constraint = getattr(getattr(exc.orig, "diag", None), "constraint_name", None)
        if constraint in {
            "allowed_accounts_bound_google_sub_key",
            "users_google_sub_key",
        }:
            raise invalid_login("identity_binding", "identity_conflict", exc) from None
        raise
    return token


def authenticate(
    session: Session, token: str | None, *, for_logout: bool = False
) -> Principal:
    if token is None or not valid_token(token):
        raise APIError(401, "authentication_required", "Sign in to continue.")
    hashed = token_hash(token)
    lock_admission(session)
    locked = session.scalar(
        select(LoginSession.token_hash)
        .where(LoginSession.token_hash == hashed)
        .with_for_update(read=not for_logout)
    )
    if locked is None:
        raise APIError(401, "authentication_required", "Sign in to continue.")
    # READ COMMITTED gives this read a fresh snapshot and a clock value
    # after both locks have been acquired.
    user = session.scalar(
        select(User)
        .join(LoginSession, LoginSession.user_id == User.id)
        .join(AllowedAccount, AllowedAccount.bound_google_sub == User.google_sub)
        .where(
            LoginSession.token_hash == hashed,
            LoginSession.expires_at > func.clock_timestamp(),
            AllowedAccount.enabled.is_(True),
        )
    )
    if user is None:
        raise APIError(401, "authentication_required", "Sign in to continue.")
    csrf = digest(token.encode(), b"family-plan csrf v1", "sha256").hex()
    return Principal(user.id, user.name, user.email, user.avatar_url, hashed, csrf)


def verify_read_binding(principal: Principal, token: str | None) -> None:
    if token is None or not compare_digest(
        token.encode(), principal.csrf_token.encode()
    ):
        raise APIError(403, "session_binding_mismatch", "Refresh your sign-in session.")


def verify_csrf(
    principal: Principal, origin: str | None, token: str | None, expected_origin: str
) -> None:
    if (
        origin != expected_origin
        or token is None
        or not compare_digest(token.encode(), principal.csrf_token.encode())
    ):
        raise APIError(403, "csrf_rejected", "The request could not be verified.")


def end_session(session: Session, principal: Principal) -> None:
    session.execute(
        delete(LoginSession).where(LoginSession.token_hash == principal.token_hash)
    )


def add_account(session: Session, address: str) -> None:
    email = normalize_email(address)
    lock_admission(session, exclusive=True)
    session.execute(
        insert(AllowedAccount)
        .values(email=email, enabled=True)
        .on_conflict_do_update(
            index_elements=[AllowedAccount.email], set_={"enabled": True}
        )
    )


def revoke_account(session: Session, address: str) -> bool:
    lock_admission(session, exclusive=True)
    account = session.get(
        AllowedAccount, normalize_email(address), with_for_update=True
    )
    if account is None:
        return False
    account.enabled = False
    if account.bound_google_sub is not None:
        user_id = (
            select(User.id)
            .where(User.google_sub == account.bound_google_sub)
            .scalar_subquery()
        )
        session.execute(delete(LoginSession).where(LoginSession.user_id == user_id))
    return True


def cleanup(session: Session) -> tuple[int, int]:
    lock_admission(session, exclusive=True)
    sessions = session.connection().execute(
        delete(LoginSession).where(LoginSession.expires_at <= func.clock_timestamp())
    )
    states = session.connection().execute(
        delete(OAuthState).where(OAuthState.expires_at <= func.clock_timestamp())
    )
    return sessions.rowcount, states.rowcount
