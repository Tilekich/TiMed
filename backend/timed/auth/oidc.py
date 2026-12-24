import re
import time
from dataclasses import dataclass
from pathlib import Path
from secrets import compare_digest
from urllib.parse import urlencode, urlsplit

import httpx2
from authlib.oauth2.rfc7636 import create_s256_code_challenge
from cryptography.fernet import Fernet
from joserfc import jwt
from joserfc.errors import JoseError
from joserfc.jwk import KeySet
from pydantic import SecretStr, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

from timed.config import ENV_FILE

TOKEN_PATTERN = re.compile(r"[A-Za-z0-9._~+/=-]{1,16384}")


class InvalidIdentity(Exception):
    """The presented credentials do not authorize an active session."""


class ProviderUnavailable(Exception):
    """An authenticated provider response could not be obtained."""


class AuthSettings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="TIMED_AUTH_", env_file=ENV_FILE, env_file_encoding="utf-8",
        extra="ignore", hide_input_in_errors=True, env_ignore_empty=True,
    )

    issuer: str
    web_origin: str
    web_app_path: str | None = None
    web_client_id: str = "timed-web"
    native_client_ids: frozenset[str] = frozenset({"timed-android", "timed-ios"})
    web_client_secret: SecretStr
    session_key: SecretStr
    ca_file: Path | None = None

    @model_validator(mode="after")
    def check_configuration(self):
        for value in (self.issuer, self.web_origin):
            url = urlsplit(value)
            if (
                not url.hostname or url.username or url.password or url.query or url.fragment
                or any(character.isspace() for character in value) or value.endswith("/")
                or "\\" in value or url.port == 0 or url.scheme != "https"
            ):
                raise ValueError("Use a canonical HTTPS origin and issuer")
        if urlsplit(self.web_origin).path or not urlsplit(self.issuer).path:
            raise ValueError("Configure a Web origin and the full realm issuer URL")
        if self.web_app_path is not None and not re.fullmatch(r"/(?:[A-Za-z0-9_-]+/)*", self.web_app_path):
            raise ValueError("Configure a same-origin Web directory path with a trailing slash")
        if not self.web_client_id or self.web_client_id in self.native_client_ids:
            raise ValueError("Web and native OIDC clients must have distinct IDs")
        if self.web_client_secret.get_secret_value() in ("", "REPLACE_ME"):
            raise ValueError("Set the confidential OIDC client secret")
        try:
            Fernet(self.session_key.get_secret_value().encode("ascii"))
        except (ValueError, UnicodeError):
            raise ValueError("Set a valid Fernet session key") from None
        return self


@dataclass(frozen=True)
class Identity:
    issuer: str
    subject: str
    session_id: str
    expires_at: int
    display_name: str


class OIDC:
    def __init__(self, settings: AuthSettings, http: httpx2.Client):
        self.settings = settings
        self.http = http
        self.endpoints = settings.issuer + "/protocol/openid-connect"
        self.callback_url = settings.web_origin + "/v1/auth/callback"
        self.client_auth = (settings.web_client_id, settings.web_client_secret.get_secret_value())

    def authorize_url(self, *, registration: bool, state: str, verifier: str, nonce: str) -> str:
        endpoint = "registrations" if registration else "auth"
        params = urlencode({
            "response_type": "code",
            "scope": "openid",
            "client_id": self.settings.web_client_id,
            "redirect_uri": self.callback_url,
            "state": state,
            "nonce": nonce,
            "code_challenge": create_s256_code_challenge(verifier),
            "code_challenge_method": "S256",
        })
        return f"{self.endpoints}/{endpoint}?{params}"

    def end_session_url(self) -> str:
        params = urlencode({
            "client_id": self.settings.web_client_id,
            "post_logout_redirect_uri": self.settings.web_origin + "/v1/auth/signed-out",
        })
        return f"{self.endpoints}/logout?{params}"

    def exchange(self, code: str, verifier: str, nonce: str) -> tuple[str, Identity]:
        tokens = self._request("POST", "token", data={
            "grant_type": "authorization_code",
            "redirect_uri": self.callback_url,
            "code": code,
            "code_verifier": verifier,
        }, invalid_grant=True)
        access_token, id_token = tokens.get("access_token"), tokens.get("id_token")
        if not isinstance(access_token, str) or not isinstance(id_token, str):
            raise InvalidIdentity()
        identity = self.introspect(access_token, web=True)
        keys = self._request("GET", "certs")
        try:
            claims = jwt.decode(id_token, KeySet.import_key_set(keys), algorithms=["RS256"]).claims
            jwt.JWTClaimsRegistry(
                iss={"essential": True, "value": identity.issuer},
                aud={"essential": True, "value": self.settings.web_client_id},
                sub={"essential": True, "value": identity.subject},
                exp={"essential": True},
                iat={"essential": True},
            ).validate(claims)
        except (JoseError, ValueError, TypeError, KeyError):
            raise InvalidIdentity() from None
        if (
            not isinstance(claims.get("nonce"), str)
            or not compare_digest(claims["nonce"].encode(), nonce.encode())
            or claims.get("azp", self.settings.web_client_id) != self.settings.web_client_id
            or claims["aud"] not in (self.settings.web_client_id, [self.settings.web_client_id])
        ):
            raise InvalidIdentity()
        return access_token, identity

    def introspect(self, token: str, *, web: bool) -> Identity:
        if not TOKEN_PATTERN.fullmatch(token):
            raise InvalidIdentity()
        claims = self._request("POST", "token/introspect", data={
            "token": token, "token_type_hint": "access_token",
        })
        clients = {self.settings.web_client_id} if web else self.settings.native_client_ids
        audience = claims.get("aud")
        expires_at, issued_at = claims.get("exp"), claims.get("iat")
        now = time.time()
        subject, session_id = claims.get("sub"), claims.get("sid")
        if (
            claims.get("active") is not True or claims.get("iss") != self.settings.issuer
            or not isinstance(claims.get("client_id"), str) or claims["client_id"] not in clients
            or claims.get("token_type") != "Bearer" or claims.get("typ") != "Bearer"
            or not (audience == self.settings.web_client_id or (
                isinstance(audience, list) and self.settings.web_client_id in audience
            ))
            or type(expires_at) is not int or type(issued_at) is not int
            or issued_at > now + 30 or expires_at <= now or not 0 < expires_at - issued_at <= 3600
            or not all(isinstance(value, str) and value.strip() and "\0" not in value
                       and len(value) <= 255 for value in (subject, session_id))
        ):
            raise InvalidIdentity()
        name = claims.get("name")
        name = name.replace("\0", "").strip()[:120] if isinstance(name, str) else ""
        return Identity(self.settings.issuer, subject, session_id, expires_at, name or "TiMed user")

    def _request(self, method: str, endpoint: str, *, data=None, invalid_grant=False) -> dict:
        try:
            response = self.http.request(
                method, f"{self.endpoints}/{endpoint}", data=data,
                auth=self.client_auth if method == "POST" else None,
            )
            if invalid_grant and response.status_code == 400:
                if response.json().get("error") == "invalid_grant":
                    raise InvalidIdentity()
            response.raise_for_status()
            payload = response.json()
            if not isinstance(payload, dict):
                raise ValueError()
        except (httpx2.HTTPError, ValueError, AttributeError):
            raise ProviderUnavailable() from None
        return payload
