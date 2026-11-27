from base64 import urlsafe_b64encode
from collections.abc import Iterator
from dataclasses import dataclass, field
from hashlib import sha256
from threading import Event
from time import time
from urllib.parse import parse_qs, urlsplit

import httpx2 as httpx
import pytest
from fastapi.testclient import TestClient
from joserfc import jwt
from joserfc.jwk import RSAKey
from sqlalchemy.orm import Session, sessionmaker

from app.auth_config import AuthConfig
from app.auth_service import add_account
from app.google_oidc import JWKS_URL, TOKEN_URL, GoogleProvider
from app.main import app

CLIENT_ID = "fixture-client"
CLIENT_SECRET = "fixture-secret"
EMAIL = "allowed@example.test"
SUBJECT = "google-123"


@dataclass
class ProviderFixture:
    key: RSAKey
    other: RSAKey
    config: AuthConfig
    nonce: str = ""
    challenge: str = ""
    claims: dict[str, object] = field(default_factory=dict)
    invalid_signature: bool = False
    exchange_failure: bool = False
    key_failure: bool = False
    malformed_keys: bool = False
    unexpected_failure: bool = False
    exchanges: int = 0
    exchange_entered: Event | None = None
    exchange_release: Event | None = None

    def handle(self, request: httpx.Request) -> httpx.Response:
        if str(request.url) == JWKS_URL:
            assert request.method == "GET"
            if self.key_failure:
                return httpx.Response(503)
            if self.malformed_keys:
                return httpx.Response(200, json={"wrong": []})
            return httpx.Response(200, json={"keys": [self.key.as_dict(private=False)]})
        assert str(request.url) == TOKEN_URL and request.method == "POST"
        form = parse_qs(request.content.decode())
        challenge = (
            urlsafe_b64encode(sha256(form["code_verifier"][0].encode()).digest())
            .decode()
            .rstrip("=")
        )
        assert challenge == self.challenge
        assert form["grant_type"] == ["authorization_code"]
        assert form["redirect_uri"] == [self.config.redirect_uri]
        assert form["client_id"] == [CLIENT_ID]
        assert form["client_secret"] == [CLIENT_SECRET]
        assert form["code"] == ["fixture-code"]
        self.exchanges += 1
        if self.exchange_entered is not None and self.exchange_release is not None:
            self.exchange_entered.set()
            assert self.exchange_release.wait(timeout=5)
        if self.unexpected_failure:
            raise RuntimeError("synthetic-private-provider-detail")
        if self.exchange_failure:
            return httpx.Response(
                400,
                json={
                    "error": "invalid_grant",
                    "error_description": "provider-sensitive",
                },
            )
        claims = {
            "iss": "https://accounts.google.com",
            "aud": CLIENT_ID,
            "iat": int(time()) - 1,
            "exp": int(time()) + 300,
            "nonce": self.nonce,
            "sub": SUBJECT,
            "email": EMAIL,
            "email_verified": True,
            "name": "Example User",
            **self.claims,
        }
        token = jwt.encode(
            {"alg": "RS256", "kid": "fixture"},
            claims,
            self.other if self.invalid_signature else self.key,
        )
        return httpx.Response(
            200,
            json={
                "id_token": token,
                "access_token": "provider-secret",
                "token_type": "Bearer",
            },
        )


@dataclass
class Browser:
    client: TestClient
    provider: ProviderFixture
    database: sessionmaker[Session]

    @property
    def config(self) -> AuthConfig:
        return self.provider.config

    def start(self, **params: str) -> tuple[str, str]:
        reply = self.client.get("/api/auth/google", params=params)
        assert reply.status_code == 303, reply.text
        url = urlsplit(reply.headers["location"])
        assert (url.scheme, url.netloc) == ("https", "accounts.google.com")
        values = parse_qs(url.query)
        assert values["redirect_uri"] == [self.config.redirect_uri]
        assert values["client_id"] == [CLIENT_ID]
        assert values["code_challenge_method"] == ["S256"]
        assert values["response_type"] == ["code"]
        assert set(values["scope"][0].split()) == {"openid", "email", "profile"}
        assert "access_type" not in values and "client_secret" not in values
        self.provider.nonce = values["nonce"][0]
        self.provider.challenge = values["code_challenge"][0]
        cookie = reply.cookies.get(self.config.binding_cookie)
        assert isinstance(cookie, str)
        return values["state"][0], cookie

    def login(
        self, email: str = EMAIL, subject: str = SUBJECT
    ) -> tuple[str, dict[str, str]]:
        with self.database.begin() as session:
            add_account(session, email)
        self.provider.claims.update(email=email, sub=subject)
        state, _ = self.start()
        reply = self.client.get(
            "/api/auth/callback", params={"state": state, "code": "fixture-code"}
        )
        assert reply.status_code == 303, reply.text
        token = self.client.cookies.get(self.config.session_cookie)
        assert isinstance(token, str)
        me = self.client.get("/api/users/me")
        assert me.status_code == 200
        return token, me.json()


@pytest.fixture(scope="module")
def signing_keys() -> tuple[RSAKey, RSAKey]:
    return (
        RSAKey.generate_key(2048, parameters={"kid": "fixture"}),
        RSAKey.generate_key(2048, parameters={"kid": "fixture"}),
    )


@pytest.fixture
def browser(
    request: pytest.FixtureRequest,
    monkeypatch: pytest.MonkeyPatch,
    auth_database: sessionmaker[Session],
    signing_keys: tuple[RSAKey, RSAKey],
) -> Iterator[Browser]:
    production = getattr(request, "param", False)
    origin = "https://family.example.test" if production else "http://127.0.0.1:8080"
    monkeypatch.setenv("APP_ENV", "production" if production else "development")
    monkeypatch.setenv("PUBLIC_ORIGIN", origin)
    monkeypatch.setenv("GOOGLE_REDIRECT_URI", f"{origin}/api/auth/callback")
    monkeypatch.setenv("GOOGLE_CLIENT_ID", CLIENT_ID)
    monkeypatch.setenv("GOOGLE_CLIENT_SECRET", CLIENT_SECRET)
    monkeypatch.setenv("SESSION_LIFETIME_SECONDS", "3600")
    config = AuthConfig.from_env()
    provider = ProviderFixture(*signing_keys, config)
    with TestClient(app, base_url=origin, follow_redirects=False) as client:
        app.state.database = auth_database
        app.state.google = GoogleProvider(
            config, transport=httpx.MockTransport(provider.handle)
        )
        yield Browser(client, provider, auth_database)
