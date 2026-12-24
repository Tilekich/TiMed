from concurrent.futures import ThreadPoolExecutor
from time import time
from urllib.parse import parse_qs, urlsplit

import httpx2
import pytest
from alembic import command
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient
from joserfc import jwt
from joserfc.jwk import RSAKey
from sqlalchemy import text

from timed.auth.oidc import AuthSettings
from timed.main import create_app

ORIGIN = "https://127.0.0.1:8443"
ISSUER = "https://127.0.0.1:8444/realms/timed"
WEB = "timed-web"
NATIVE = "timed-android"


class SyntheticProvider:
    def __init__(self):
        self.tokens = {}
        self.nonce = ""
        self.bad_id_token = False
        self.key = RSAKey.generate_key(2048, parameters={"kid": "synthetic"})
        self.exchange_calls = 0
        self.offline = False

    def add(self, token, *, subject="synthetic-alice", sid="session-a", client=NATIVE, **claims):
        self.tokens[token] = {
            "active": True, "iss": ISSUER, "sub": subject, "sid": sid,
            "client_id": client, "aud": [WEB], "exp": int(time()) + 300, "iat": int(time()),
            "token_type": "Bearer", "typ": "Bearer", "name": subject, **claims,
        }
        return {"Authorization": f"Bearer {token}"}

    def __call__(self, request):
        if self.offline:
            raise httpx2.ConnectError("synthetic provider offline", request=request)
        url = str(request.url)
        data = parse_qs(request.content.decode())
        if url.endswith("/token/introspect"):
            return httpx2.Response(200, json=self.tokens.get(data["token"][0], {"active": False}))
        if url.endswith("/certs"):
            return httpx2.Response(200, json={"keys": [self.key.as_dict(private=False)]})
        if url.endswith("/token"):
            self.exchange_calls += 1
            assert data["grant_type"] == ["authorization_code"]
            assert len(data["code_verifier"][0]) >= 43
            token = "synthetic-web"
            self.add(token, client=WEB)
            signing_key = RSAKey.generate_key(2048) if self.bad_id_token else self.key
            id_token = jwt.encode(
                {"alg": "RS256", "kid": "synthetic"},
                {"iss": ISSUER, "aud": WEB, "sub": "synthetic-alice", "nonce": self.nonce,
                 "iat": int(time()), "exp": int(time()) + 300},
                signing_key,
            )
            return httpx2.Response(200, json={"access_token": token, "id_token": id_token})
        pytest.fail("Unexpected provider endpoint")


@pytest.fixture
def authentication(local_postgresql):
    owner, alembic, settings = local_postgresql
    command.upgrade(alembic, "head")
    try:
        provider = SyntheticProvider()
        config = AuthSettings(
            issuer=ISSUER, web_origin=ORIGIN, web_client_secret="synthetic-test-secret",
            session_key=Fernet.generate_key().decode(),
        )
        app = create_app(
            settings.model_copy(update={"auth_enabled": True}), auth_settings=config,
            oidc_transport=httpx2.MockTransport(provider),
        )
        with TestClient(app, base_url=ORIGIN, follow_redirects=False) as client:
            yield client, provider, owner
    finally:
        command.downgrade(alembic, "base")


def test_registration_is_atomic_and_profiles_use_rls_on_same_connection(authentication):
    client, provider, owner = authentication
    alice = provider.add("synthetic-a")
    bob = provider.add("synthetic-b", subject="synthetic-bob", sid="session-b")
    assert client.get("/v1/me", headers=alice).status_code == 401
    first = client.post("/v1/auth/session", headers=alice)
    assert first.status_code == 200
    with client.app.state.database.transaction() as session:
        pid = session.scalar(text("SELECT pg_backend_pid()"))
        assert session.scalar(text("SELECT app.actor()")) is None

    second = client.post("/v1/auth/session", headers=bob)
    assert second.status_code == 200
    assert first.json()["id"] != second.json()["id"]
    assert first.json()["personal_household_id"] != second.json()["personal_household_id"]
    assert client.post("/v1/auth/session", headers=alice).json() == first.json()
    assert client.get(f"/v1/me?actor_id={first.json()['id']}", headers=bob).json() == second.json()
    assert client.get("/v1/me", headers=alice).json() == first.json()
    assert client.get("/v1/me").status_code == 401
    with client.app.state.database.transaction() as session:
        assert session.scalar(text("SELECT pg_backend_pid()")) == pid
        assert session.scalar(text("SELECT app.actor()")) is None
        assert session.scalar(text("SELECT count(*) FROM app.profiles")) == 0
    with owner.connect() as connection:
        assert connection.scalar(text("SELECT count(*) FROM app.accounts")) == 2
        assert connection.scalar(text("SELECT count(*) FROM app.cabinets")) == 2
        assert connection.scalar(text("SELECT count(*) FROM app.members WHERE role='owner'")) == 2


def test_web_app_return_path_after_browser_login_and_logout(local_postgresql):
    owner, alembic, settings = local_postgresql
    command.upgrade(alembic, "head")
    try:
        provider = SyntheticProvider()
        config = AuthSettings(issuer=ISSUER, web_origin=ORIGIN, web_app_path="/timed/",
                              web_client_secret="synthetic-test-secret", session_key=Fernet.generate_key().decode())
        app = create_app(settings.model_copy(update={"auth_enabled": True}), auth_settings=config,
                         oidc_transport=httpx2.MockTransport(provider))
        with TestClient(app, base_url=ORIGIN, follow_redirects=False) as client:
            assert client.get("/v1/me").status_code == 401
            params = _start_callback(client, provider, "/v1/auth/register")
            result = client.get("/v1/auth/callback", params=params)
            assert result.status_code == 303 and result.headers["location"] == "/timed/"
            assert client.get("/v1/me").status_code == 200
            result = client.post("/v1/auth/logout", headers={"Origin": ORIGIN})
            assert result.status_code == 303 and urlsplit(result.headers["location"]).hostname == "127.0.0.1"
            returned = client.get("/v1/auth/signed-out?next=https://example.invalid/")
            assert returned.status_code == 303 and returned.headers["location"] == "/timed/"
            assert client.get("/v1/me").status_code == 401
    finally:
        command.downgrade(alembic, "base")


@pytest.mark.parametrize("path", ["//example.invalid/", "/../", "/%2fexample.invalid/", "https://example.invalid/"])
def test_web_app_return_path_cannot_redirect_to_another_origin(path):
    with pytest.raises(ValueError, match="same-origin Web directory"):
        AuthSettings(issuer=ISSUER, web_origin=ORIGIN, web_app_path=path,
                     web_client_secret="synthetic-test-secret", session_key=Fernet.generate_key().decode())


def test_logout_revokes_provider_session_and_disabled_account_cannot_rejoin(authentication):
    client, provider, owner = authentication
    first = provider.add("synthetic-first")
    renewed = provider.add("synthetic-renewed")  # Same provider session, different access token.
    independent = provider.add("synthetic-new-session", sid="session-other")
    assert client.post("/v1/auth/session", headers=first).status_code == 200
    assert client.post("/v1/auth/logout", headers=first).status_code == 204
    assert client.get("/v1/me", headers=first).status_code == 401
    assert client.post("/v1/auth/session", headers=renewed).status_code == 401
    assert client.get("/v1/me", headers=independent).status_code == 200
    with owner.begin() as connection:
        connection.execute(text("UPDATE app.accounts SET disabled_at = now()"))
    assert client.get("/v1/me", headers=independent).status_code == 401
    assert client.post("/v1/auth/session", headers=independent).status_code == 401


def test_invalid_and_expired_tokens_do_not_create_accounts(authentication):
    client, provider, owner = authentication
    headers = [
        {"Authorization": "Bearer synthetic-forged-token"},
        provider.add("synthetic-expired", exp=int(time()) - 1),
        provider.add("synthetic-issuer", iss="https://other.example"),
        provider.add("synthetic-audience", aud="other-api"),
        provider.add("synthetic-client", client="other-client"),
        provider.add("synthetic-refresh", typ="Refresh"),
        provider.add("synthetic-inactive", active=False),
        provider.add("synthetic-web-as-bearer", client=WEB),
    ]
    for invalid in headers:
        assert client.post("/v1/auth/session", headers=invalid).status_code == 401
        assert client.get("/v1/me", headers=invalid).status_code == 401
    provider.offline = True
    assert client.get("/v1/me", headers=headers[0]).status_code == 503
    with owner.connect() as connection:
        assert connection.scalar(text("SELECT count(*) FROM app.accounts")) == 0


def _start_callback(client, provider, start):
    response = client.get(start)
    assert response.status_code == 303
    assert {"Secure", "HttpOnly", "SameSite=lax"} <= set(
        item.strip() for item in response.headers["set-cookie"].split(";")
    )
    target = urlsplit(response.headers["location"])
    assert target.path.endswith("/registrations" if start.endswith("register") else "/auth")
    params = parse_qs(target.query)
    assert params["code_challenge_method"] == ["S256"]
    provider.nonce = params["nonce"][0]
    return {"state": params["state"][0], "code": "synthetic-code", "iss": ISSUER}


def test_browser_registration_cookie_csrf_and_provider_outage(authentication):
    client, provider, owner = authentication
    params = _start_callback(client, provider, "/v1/auth/register")
    assert client.get("/v1/auth/callback", params={**params, "state": "bad"}).status_code == 401
    assert client.get("/v1/auth/callback", params={**params, "iss": "https://other.example"}).status_code == 401
    callback = client.get("/v1/auth/callback", params=params)
    assert callback.status_code == 303
    assert "synthetic-web" not in callback.headers["set-cookie"]
    assert callback.headers["location"] == "/v1/me"
    assert client.get("/v1/me").status_code == 200
    with owner.connect() as connection:
        assert connection.scalar(text("SELECT access_token FROM auth.web_sessions")) != b"synthetic-web"
    assert client.get("/v1/auth/callback", params=params).status_code == 401
    assert provider.exchange_calls == 1
    assert client.post("/v1/auth/logout", headers={"Origin": "https://other.example"}).status_code == 403
    assert client.get("/v1/me").status_code == 200
    provider.offline = True
    assert client.get("/v1/me").status_code == 503
    logout = client.post("/v1/auth/logout", headers={"Origin": ORIGIN})
    assert logout.status_code == 303
    assert urlsplit(logout.headers["location"]).path.endswith("/logout")
    provider.offline = False
    assert client.get("/v1/me").status_code == 401
    assert client.get("/v1/auth/signed-out").status_code == 204


def test_browser_rejects_forged_id_token_and_consumes_callback(authentication):
    client, provider, owner = authentication
    params = _start_callback(client, provider, "/v1/auth/login")
    provider.bad_id_token = True
    assert client.get("/v1/auth/callback", params=params).status_code == 401
    provider.bad_id_token = False
    assert client.get("/v1/auth/callback", params=params).status_code == 401
    assert provider.exchange_calls == 1
    with owner.connect() as connection:
        assert connection.scalar(text("SELECT count(*) FROM app.accounts")) == 0


def test_browser_logout_cancels_an_unconsumed_login(authentication):
    client, provider, _ = authentication
    params = _start_callback(client, provider, "/v1/auth/login")
    flow_cookie = client.cookies.get("__Host-timed-flow")
    assert client.post("/v1/auth/logout", headers={"Origin": ORIGIN}).status_code == 303
    client.cookies.set("__Host-timed-flow", flow_cookie)
    assert client.get("/v1/auth/callback", params=params).status_code == 401
    assert provider.exchange_calls == 0


def test_concurrent_provisioning_and_auth_revision_rollback(local_postgresql):
    owner, alembic, settings = local_postgresql
    command.upgrade(alembic, "0001_postgresql_v1")
    try:
        command.upgrade(alembic, "head")
        provider = SyntheticProvider()
        auth_config = AuthSettings(
            issuer=ISSUER, web_origin=ORIGIN, web_client_secret="synthetic-test-secret",
            session_key=Fernet.generate_key().decode(),
        )
        app = create_app(
            settings.model_copy(update={"auth_enabled": True, "pool_size": 2}),
            auth_settings=auth_config, oidc_transport=httpx2.MockTransport(provider),
        )
        headers = provider.add("synthetic-concurrent")
        with TestClient(app, base_url=ORIGIN) as client, ThreadPoolExecutor(max_workers=2) as pool:
            first, second = [
                task.result() for task in (
                    pool.submit(client.post, "/v1/auth/session", headers=headers),
                    pool.submit(client.post, "/v1/auth/session", headers=headers),
                )
            ]
        assert first.status_code == second.status_code == 200
        assert first.json() == second.json()
        command.downgrade(alembic, "0001_postgresql_v1")
        with owner.connect() as connection:
            assert connection.scalar(text("SELECT to_regnamespace('auth')")) is None
            assert connection.scalar(text("SELECT count(*) FROM app.accounts")) == 1
            assert connection.scalar(text("SELECT count(*) FROM app.cabinets")) == 1
        command.upgrade(alembic, "head")
    finally:
        command.downgrade(alembic, "base")
