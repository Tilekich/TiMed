import json
import time
from hashlib import sha256
from secrets import compare_digest

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import JSONResponse, RedirectResponse

from timed.auth.oidc import TOKEN_PATTERN, Identity, InvalidIdentity, ProviderUnavailable
from timed.auth.service import FLOW_TTL, OPAQUE_HANDLE, Accounts, Profile

router = APIRouter(prefix="/v1", tags=["authentication"])
_FLOW = "__Host-timed-flow"
_SESSION = "__Host-timed-session"
_HEADERS = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"}


def invalid_identity_response(_request: Request, _error: InvalidIdentity) -> Response:
    return JSONResponse(
        {"detail": "Authentication required"}, status_code=401,
        headers={**_HEADERS, "WWW-Authenticate": "Bearer"},
    )


def unavailable_response(_request: Request, _error: ProviderUnavailable) -> Response:
    return JSONResponse({"detail": "Authentication unavailable"}, status_code=503, headers=_HEADERS)


def get_accounts(request: Request) -> Accounts:
    accounts = request.app.state.accounts
    if accounts is None:
        raise ProviderUnavailable()
    return accounts


def _bearer(request: Request) -> str | None:
    values = request.headers.getlist("authorization")
    if not values:
        return None
    scheme, _, token = values[0].partition(" ")
    if len(values) != 1 or scheme.lower() != "bearer" or not TOKEN_PATTERN.fullmatch(token):
        raise InvalidIdentity()
    return token


def request_identity(request: Request, accounts: Accounts, *, writing: bool = False) -> Identity:
    token = _bearer(request)
    if token is not None:
        return accounts.oidc.introspect(token, web=False)
    handle = request.cookies.get(_SESSION, "")
    if writing and handle and request.headers.getlist("origin") != [accounts.oidc.settings.web_origin]:
        raise HTTPException(403, "Invalid origin", headers=_HEADERS)
    return accounts.web_identity(handle)


def request_session_binding(request: Request, identity: Identity) -> str:
    """Distinguish Web sessions even when they share one provider SSO session."""
    handle = request.cookies.get(_SESSION, "") if _bearer(request) is None else ""
    return sha256(json.dumps([identity.issuer, identity.session_id, handle]).encode()).hexdigest()


def _set_cookie(response: Response, name: str, value: str, max_age: int) -> None:
    response.set_cookie(
        name, value, max_age=max_age, path="/", secure=True, httponly=True, samesite="lax",
    )


def _delete_cookie(response: Response, name: str) -> None:
    response.delete_cookie(name, path="/", secure=True, httponly=True, samesite="lax")


def _start(request: Request, *, registration: bool) -> Response:
    state, endpoint = get_accounts(request).begin_web_flow(registration=registration)
    response = RedirectResponse(endpoint, status_code=303, headers=_HEADERS)
    _set_cookie(response, _FLOW, state, FLOW_TTL)
    return response


@router.get("/auth/register", response_class=RedirectResponse)
def register(request: Request) -> Response:
    return _start(request, registration=True)


@router.get("/auth/login", response_class=RedirectResponse)
def login(request: Request) -> Response:
    return _start(request, registration=False)


@router.get("/auth/callback", response_class=RedirectResponse)
def callback(request: Request) -> Response:
    accounts = get_accounts(request)
    state = request.query_params.get("state", "")
    code = request.query_params.get("code", "")
    cookie = request.cookies.get(_FLOW, "")
    if (
        not OPAQUE_HANDLE.fullmatch(state)
        or not OPAQUE_HANDLE.fullmatch(cookie)
        or not compare_digest(state, cookie)
        or request.query_params.get("iss") != accounts.oidc.settings.issuer
        or not TOKEN_PATTERN.fullmatch(code)
        or any(len(request.query_params.getlist(key)) != 1 for key in ("state", "code", "iss"))
    ):
        raise InvalidIdentity()
    handle, expires_at = accounts.finish_web_flow(state, code)
    response = RedirectResponse(accounts.oidc.settings.web_app_path or "/v1/me", status_code=303, headers=_HEADERS)
    _delete_cookie(response, _FLOW)
    _set_cookie(response, _SESSION, handle, max(0, int(expires_at - time.time())))
    return response


@router.post("/auth/session")
def native_session(request: Request, response: Response) -> Profile:
    accounts = get_accounts(request)
    token = _bearer(request)
    if token is None:
        raise InvalidIdentity()
    response.headers.update(_HEADERS)
    return accounts.profile(accounts.oidc.introspect(token, web=False), provision=True)


@router.get("/me")
def me(request: Request, response: Response) -> Profile:
    accounts = get_accounts(request)
    response.headers.update(_HEADERS)
    return accounts.profile(request_identity(request, accounts))


@router.post("/auth/logout")
def logout(request: Request) -> Response:
    accounts = get_accounts(request)
    token = _bearer(request)
    if token is not None:
        accounts.revoke_native(accounts.oidc.introspect(token, web=False))
        return Response(status_code=204, headers=_HEADERS)

    if request.headers.getlist("origin") != [accounts.oidc.settings.web_origin]:
        raise HTTPException(403, "Invalid origin", headers=_HEADERS)
    accounts.revoke_web(request.cookies.get(_SESSION, ""), request.cookies.get(_FLOW, ""))
    response = RedirectResponse(accounts.oidc.end_session_url(), status_code=303, headers=_HEADERS)
    _delete_cookie(response, _SESSION)
    _delete_cookie(response, _FLOW)
    return response


@router.get("/auth/signed-out", status_code=204)
def signed_out(request: Request) -> Response:
    accounts = request.app.state.accounts
    path = accounts.oidc.settings.web_app_path if accounts is not None else None
    return RedirectResponse(path, status_code=303, headers=_HEADERS) if path else Response(status_code=204, headers=_HEADERS)
