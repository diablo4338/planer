"""Signed Google provider fixture for the disposable browser Compose stack."""

import json
import os
from base64 import urlsafe_b64decode
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from urllib.parse import parse_qs, urlencode

import httpx2 as httpx
from fastapi import FastAPI
from joserfc.jwk import RSAKey

from app.auth_config import AuthConfig
from app.google_oidc import TOKEN_URL, GoogleProvider
from app.main import app
from tests.auth_fixtures import CLIENT_ID, CLIENT_SECRET, ProviderFixture

normal_lifespan = app.router.lifespan_context


@asynccontextmanager
async def signed_provider_lifespan(application: FastAPI) -> AsyncIterator[None]:
    assert os.environ["POSTGRES_DB"] == "family_plan_stage3_demo"
    assert os.environ["PUBLIC_ORIGIN"] == "http://127.0.0.1:8082"
    assert os.environ["APP_ENV"] == "development"
    config = AuthConfig.from_env()
    assert (config.client_id, config.client_secret) == (CLIENT_ID, CLIENT_SECRET)
    key = RSAKey.generate_key(2048, parameters={"kid": "fixture"})

    def handle(request: httpx.Request) -> httpx.Response:
        fixture = ProviderFixture(key, key, config)
        if str(request.url) == TOKEN_URL:
            fields = parse_qs(request.content.decode())
            code = fields["code"][0]
            data = json.loads(urlsafe_b64decode(code + "=" * (-len(code) % 4)))
            user = data["user"]
            assert user in {"maria", "alex"}
            fixture.nonce = data["nonce"]
            fixture.challenge = data["challenge"]
            fixture.claims.update(
                sub=f"stage3-{user}",
                email=f"{user}@example.test",
                name={"maria": "Мария", "alex": "Алексей"}[user],
            )
            fields["code"] = ["fixture-code"]
            request = httpx.Request(
                request.method, request.url, content=urlencode(fields, doseq=True)
            )
        return fixture.handle(request)

    async with normal_lifespan(application):
        application.state.google = GoogleProvider(
            config, transport=httpx.MockTransport(handle)
        )
        yield


app.router.lifespan_context = signed_provider_lifespan
