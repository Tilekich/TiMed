import os
import time
from html.parser import HTMLParser
from pathlib import Path
from ssl import create_default_context
from urllib.parse import parse_qs, urlencode, urljoin, urlsplit
from uuid import uuid4

import httpx2
import pytest
from alembic import command
from authlib.oauth2.rfc7636 import create_s256_code_challenge
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient

from timed.auth.oidc import AuthSettings
from timed.main import create_app

PROVIDER = "https://127.0.0.1:8444"
ISSUER = PROVIDER + "/realms/timed"
ORIGIN = "https://127.0.0.1:8443"
NATIVE_REDIRECT = "http://127.0.0.1:8766/callback"


class LoginForm(HTMLParser):
    def __init__(self, html, form_id):
        super().__init__()
        self.form_id = form_id
        self.action = None
        self.feed(html)

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "form" and attrs.get("id") == self.form_id:
            self.action = attrs["action"]


def _submit(browser, page, form_id, fields):
    assert page.status_code == 200
    form = LoginForm(page.text, form_id)
    assert form.action
    path = urljoin(str(page.url), form.action)
    assert path.startswith(ISSUER + "/login-actions/")
    result = browser.post(path, data=fields)
    assert result.status_code in (302, 303)
    return result.headers["location"]


def _native_token(username, password, ca_file):
    verifier = uuid4().hex + uuid4().hex
    endpoints = ISSUER + "/protocol/openid-connect"
    with httpx2.Client(timeout=10, trust_env=False, verify=create_default_context(cafile=ca_file)) as browser:
        page = browser.get(endpoints + "/auth?" + urlencode({
            "client_id": "timed-android", "response_type": "code", "scope": "openid",
            "redirect_uri": NATIVE_REDIRECT, "state": "synthetic-native",
            "code_challenge": create_s256_code_challenge(verifier), "code_challenge_method": "S256",
        }))
        redirect = _submit(browser, page, "kc-form-login", {"username": username, "password": password})
        assert redirect.startswith(NATIVE_REDIRECT + "?")
        code = parse_qs(urlsplit(redirect).query)["code"][0]
        token = browser.post(endpoints + "/token", data={
            "grant_type": "authorization_code", "client_id": "timed-android",
            "redirect_uri": NATIVE_REDIRECT, "code": code, "code_verifier": verifier,
        })
        assert token.status_code == 200
        return token.json()


def test_real_keycloak_web_native_and_revocation(local_postgresql):
    admin_password = os.environ.get("TIMED_TEST_KEYCLOAK_ADMIN_PASSWORD")
    if not admin_password:
        pytest.skip("Start the disposable local Keycloak realm per AUTHENTICATION.md")
    ca_file = os.environ["TIMED_TEST_KEYCLOAK_CA_FILE"]
    _, alembic, settings = local_postgresql
    root = PROVIDER + "/admin/realms/timed"
    suffix = uuid4().hex
    username = f"synthetic-{suffix}"
    password = uuid4().hex
    with httpx2.Client(timeout=10, trust_env=False, verify=create_default_context(cafile=ca_file)) as admin:
        bootstrap = admin.post(PROVIDER + "/realms/master/protocol/openid-connect/token", data={
            "grant_type": "password", "client_id": "admin-cli", "username": "timed-test-admin",
            "password": admin_password,
        })
        assert bootstrap.status_code == 200
        admin.headers["Authorization"] = "Bearer " + bootstrap.json()["access_token"]
        web_client = admin.get(root + "/clients", params={"clientId": "timed-web"}).json()[0]
        credential = admin.get(root + f"/clients/{web_client['id']}/client-secret")
        assert credential.status_code == 200
        auth = AuthSettings(
            issuer=ISSUER, web_origin=ORIGIN, web_client_secret=credential.json()["value"],
            session_key=Fernet.generate_key().decode(), ca_file=Path(ca_file),
        )
        command.upgrade(alembic, "head")
        try:
            app = create_app(settings.model_copy(update={"auth_enabled": True}), auth_settings=auth)
            with TestClient(app, base_url=ORIGIN, follow_redirects=False) as api:
                register = api.get("/v1/auth/register")
                assert register.status_code == 303
                with httpx2.Client(
                    timeout=10, trust_env=False, verify=create_default_context(cafile=ca_file),
                ) as browser:
                    redirect = _submit(
                        browser, browser.get(register.headers["location"]), "kc-register-form", {
                            "username": username, "firstName": "Synthetic", "lastName": "Tester",
                            "email": f"{username}@example.invalid", "password": password,
                            "password-confirm": password,
                        },
                    )
                assert redirect.startswith(ORIGIN + "/v1/auth/callback?")
                assert api.get(redirect).status_code == 303
                profile = api.get("/v1/me")
                assert profile.status_code == 200
                assert profile.json()["display_name"] == "Synthetic Tester"

                login = api.get("/v1/auth/login")
                assert login.status_code == 303
                with httpx2.Client(
                    timeout=10, trust_env=False, verify=create_default_context(cafile=ca_file),
                ) as browser:
                    redirect = _submit(
                        browser, browser.get(login.headers["location"]), "kc-form-login",
                        {"username": username, "password": password},
                    )
                assert redirect.startswith(ORIGIN + "/v1/auth/callback?")
                assert api.get(redirect).status_code == 303
                assert api.get("/v1/me").json() == profile.json()

                tokens = _native_token(username, password, ca_file)
                headers = {"Authorization": "Bearer " + tokens["access_token"]}
                assert api.post("/v1/auth/session", headers=headers).json() == profile.json()
                assert api.get("/v1/me", headers={"Authorization": headers["Authorization"] + "Z"}).status_code == 401
                assert api.get("/v1/me", headers={
                    "Authorization": "Bearer " + tokens["refresh_token"],
                }).status_code == 401

                assert api.post("/v1/auth/logout", headers=headers).status_code == 204
                assert api.get("/v1/me", headers=headers).status_code == 401
                assert api.get("/v1/me").status_code == 200

                short_tokens = _native_token(username, password, ca_file)
                short_headers = {"Authorization": "Bearer " + short_tokens["access_token"]}
                assert api.get("/v1/me", headers=short_headers).status_code == 200
                lifespan = short_tokens["expires_in"]
                assert 1 <= lifespan <= 15, "Use the documented short-lived test client configuration"
                time.sleep(lifespan + 1)
                assert api.get("/v1/me", headers=short_headers).status_code == 401

                # Separate provider sessions remain active until the IdP revokes the account's sessions.
                assert api.get("/v1/me").status_code == 200
                user = admin.get(root + "/users", params={"username": username, "exact": "true"}).json()[0]
                assert admin.post(root + f"/users/{user['id']}/logout").status_code == 204
                assert api.get("/v1/me").status_code == 401
                assert api.post("/v1/auth/logout", headers={"Origin": ORIGIN}).status_code == 303
        finally:
            try:
                users = admin.get(root + "/users", params={"username": username, "exact": "true"}).json()
                for user in users:
                    assert admin.delete(root + f"/users/{user['id']}").status_code == 204
            finally:
                command.downgrade(alembic, "base")
