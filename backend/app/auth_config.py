from __future__ import annotations

import os
from dataclasses import dataclass, field
from urllib.parse import urlsplit

STATE_SECONDS = 600


@dataclass(frozen=True)
class AuthConfig:
    production: bool
    origin: str
    redirect_uri: str
    client_id: str = field(repr=False)
    client_secret: str = field(repr=False)
    session_seconds: int

    @property
    def session_cookie(self) -> str:
        return "__Host-session" if self.production else "family_plan_session"

    @property
    def binding_cookie(self) -> str:
        return "__Host-oauth-binding" if self.production else "family_plan_oauth"

    @classmethod
    def from_env(cls) -> AuthConfig:
        mode = os.getenv("APP_ENV", "development")
        if mode not in {"development", "production"}:
            raise ValueError("APP_ENV must be development or production")
        production = mode == "production"
        origin = os.getenv("PUBLIC_ORIGIN") or (
            "" if production else "http://127.0.0.1:8080"
        )
        url = urlsplit(origin)
        if (
            not url.hostname
            or url.username is not None
            or origin != f"{url.scheme}://{url.netloc}"
            or url.scheme not in {"http", "https"}
            or (
                url.scheme == "http"
                and (
                    production or url.hostname not in {"127.0.0.1", "localhost", "::1"}
                )
            )
        ):
            raise ValueError(
                "PUBLIC_ORIGIN requires HTTPS or development loopback HTTP"
            )
        redirect_uri = os.getenv("GOOGLE_REDIRECT_URI") or f"{origin}/api/auth/callback"
        if redirect_uri != f"{origin}/api/auth/callback":
            raise ValueError(
                "GOOGLE_REDIRECT_URI must match PUBLIC_ORIGIN and the callback path"
            )
        lifetime = int(os.getenv("SESSION_LIFETIME_SECONDS", "604800"))
        if not 60 <= lifetime <= 2_592_000:
            raise ValueError("Invalid session lifetime")
        client_id = os.getenv("GOOGLE_CLIENT_ID", "")
        client_secret = os.getenv("GOOGLE_CLIENT_SECRET", "")
        if production and not all(
            value and not any(character.isspace() for character in value)
            for value in (client_id, client_secret)
        ):
            raise ValueError("Production Google OAuth credentials are required")
        return cls(
            production,
            origin,
            redirect_uri,
            client_id,
            client_secret,
            lifetime,
        )
