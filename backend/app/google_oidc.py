from collections.abc import Callable
from dataclasses import dataclass
from hmac import compare_digest
from typing import cast

import httpx2 as httpx
from authlib.common.errors import AuthlibBaseError  # type: ignore[import-untyped]
from authlib.integrations.httpx_client import OAuth2Client  # type: ignore[import-untyped]
from joserfc import jwt
from joserfc.errors import DecodeError, InvalidPayloadError, JoseError
from joserfc.jwk import KeySet, KeySetSerialization
from joserfc.jwt import JWTClaimsRegistry

from app.api_errors import APIError
from app.auth_config import AuthConfig
from app.oauth_diagnostics import oauth_failure

AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth"
TOKEN_URL = "https://oauth2.googleapis.com/token"
JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs"


@dataclass(frozen=True)
class GoogleIdentity:
    subject: str
    email: str
    name: str


def invalid_login(
    stage: str,
    reason: str,
    exception: Exception | None = None,
    status: int | None = None,
) -> APIError:
    oauth_failure(stage, reason, exception, status)
    return APIError(
        400, "login_failed", "Google sign-in could not be completed. Start again."
    )


def normalize_email(value: str) -> str:
    email = value.strip().lower()
    local, separator, domain = email.partition("@")
    if not separator or not local or not domain or "@" in domain or len(email) > 320:
        raise ValueError("Enter a valid email address")
    if any(character.isspace() or not character.isprintable() for character in email):
        raise ValueError("Enter a valid email address")
    return email


class GoogleProvider:
    def __init__(
        self, config: AuthConfig, transport: httpx.BaseTransport | None = None
    ) -> None:
        self.config = config
        self.transport = transport

    def _client(
        self,
        event_hooks: dict[str, list[Callable[[httpx.Response], None]]] | None = None,
    ) -> OAuth2Client:
        return OAuth2Client(
            self.config.client_id,
            self.config.client_secret,
            scope="openid email profile",
            redirect_uri=self.config.redirect_uri,
            code_challenge_method="S256",
            token_endpoint_auth_method="client_secret_post",
            transport=self.transport,
            timeout=10,
            trust_env=False,
            event_hooks=event_hooks,
        )

    def authorization_url(self, state: str, nonce: str, verifier: str) -> str:
        with self._client() as client:
            url, _ = client.create_authorization_url(
                AUTHORIZE_URL, state=state, nonce=nonce, code_verifier=verifier
            )
        return str(url)

    def exchange(self, code: str, nonce: str, verifier: str) -> GoogleIdentity:
        status: int | None = None

        def capture_status(response: httpx.Response) -> None:
            nonlocal status
            status = response.status_code

        stage = "code_exchange"
        try:
            with self._client({"response": [capture_status]}) as client:
                token = client.fetch_token(TOKEN_URL, code=code, code_verifier=verifier)
            stage = "id_token_parsing"
            id_token = token.get("id_token")
            if not isinstance(id_token, str) or id_token.count(".") != 2:
                raise invalid_login(
                    stage, "missing_or_malformed_id_token", status=status
                )
            stage = "jwks"
            status = None
            with httpx.Client(
                transport=self.transport, timeout=10, trust_env=False
            ) as client:
                response = client.get(JWKS_URL)
                status = response.status_code
                response.raise_for_status()
                key_data = response.json()
                if not isinstance(key_data, dict) or not isinstance(
                    key_data.get("keys"), list
                ):
                    raise invalid_login(stage, "malformed_jwks", status=status)
                keys = KeySet.import_key_set(cast(KeySetSerialization, key_data))
            stage = "signature"
            claims = jwt.decode(id_token, keys, algorithms=["RS256"]).claims
            stage = "claims"
            status = None
            JWTClaimsRegistry(
                leeway=0,
                iss={
                    "essential": True,
                    "values": ["https://accounts.google.com", "accounts.google.com"],
                },
                aud={"essential": True, "value": self.config.client_id},
                exp={"essential": True},
                iat={"essential": True},
            ).validate(claims)

            audience = claims["aud"]
            azp = claims.get("azp")
            if audience not in (self.config.client_id, [self.config.client_id]) or (
                azp is not None and azp != self.config.client_id
            ):
                raise invalid_login("audience", "audience_mismatch")
            token_nonce = claims.get("nonce")
            if not isinstance(token_nonce, str) or not compare_digest(
                token_nonce.encode(), nonce.encode()
            ):
                raise invalid_login("nonce", "nonce_mismatch")
            if claims.get("email_verified") is not True:
                raise invalid_login("verified_email", "email_unverified")
            subject, value = claims.get("sub"), claims.get("email")
            if (
                not isinstance(subject, str)
                or not 1 <= len(subject) <= 255
                or not subject.isprintable()
            ):
                raise invalid_login("identity_claims", "invalid_subject")
            if not isinstance(value, str):
                raise invalid_login("identity_claims", "missing_email")
            stage = "identity_claims"
            email = normalize_email(value)
            name = claims.get("name")
            display_name = name.strip()[:200] if isinstance(name, str) else ""
            if not display_name or not display_name.isprintable():
                display_name = email
            return GoogleIdentity(subject, email, display_name)
        except (
            AuthlibBaseError,
            httpx.HTTPError,
            JoseError,
            KeyError,
            ValueError,
            TypeError,
        ) as exc:
            if stage == "signature" and isinstance(
                exc, (DecodeError, InvalidPayloadError)
            ):
                stage = "id_token_parsing"
            if stage == "claims":
                claim = getattr(exc, "claim", None)
                stage = {
                    "iss": "issuer",
                    "aud": "audience",
                    "exp": "expiration",
                    "iat": "issued_at",
                    "nbf": "not_before",
                }.get(claim if isinstance(claim, str) else "", stage)
            reason = (
                "provider_failure" if stage == "code_exchange" else "validation_failed"
            )
            if stage == "code_exchange" and status is not None:
                stage = "token_endpoint_response"
                error = getattr(exc, "error", None)
                if error in (
                    "invalid_grant",
                    "invalid_client",
                    "invalid_request",
                    "unauthorized_client",
                ):
                    reason = error
            raise invalid_login(stage, reason, exc, status) from None
