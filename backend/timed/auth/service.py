import re
import time
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime, timezone
from hashlib import sha256
from secrets import token_urlsafe
from uuid import UUID

from cryptography.fernet import Fernet, InvalidToken
from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.orm import Session

from timed.auth.oidc import Identity, InvalidIdentity, OIDC
from timed.db import Database

OPAQUE_HANDLE = re.compile(r"[A-Za-z0-9_-]{43}")
FLOW_TTL = 300


def _digest(value: str) -> bytes:
    return sha256(value.encode()).digest()


class Profile(BaseModel):
    id: UUID
    display_name: str
    personal_household_id: UUID


class Accounts:
    def __init__(self, database: Database, oidc: OIDC):
        self.database = database
        self.oidc = oidc
        self.cipher = Fernet(oidc.settings.session_key.get_secret_value().encode("ascii"))

    def begin_web_flow(self, *, registration: bool) -> tuple[str, str]:
        state, verifier, nonce = token_urlsafe(32), token_urlsafe(48), token_urlsafe(32)
        with self.database.transaction() as session:
            session.execute(text("DELETE FROM auth.web_flows WHERE expires_at <= now()"))
            session.execute(text("""
                INSERT INTO auth.web_flows(state_hash, code_verifier, nonce, expires_at)
                VALUES (:state, :verifier, :nonce, now() + :ttl * interval '1 second')
            """), {"state": _digest(state), "verifier": verifier, "nonce": nonce, "ttl": FLOW_TTL})
        return state, self.oidc.authorize_url(
            registration=registration, state=state, verifier=verifier, nonce=nonce,
        )

    def finish_web_flow(self, state: str, code: str) -> tuple[str, int]:
        # Consume and commit before the network exchange, including on callback failure.
        with self.database.transaction() as session:
            flow = session.execute(text("""
                DELETE FROM auth.web_flows WHERE state_hash = :state AND expires_at > now()
                RETURNING code_verifier, nonce
            """), {"state": _digest(state)}).one_or_none()
        if flow is None:
            raise InvalidIdentity()

        token, identity = self.oidc.exchange(code, flow.code_verifier, flow.nonce)
        handle = token_urlsafe(32)
        with self.database.transaction() as session:
            self._account(session, identity, provision=True)
            session.execute(text("DELETE FROM auth.web_sessions WHERE expires_at <= now()"))
            session.execute(text("""
                INSERT INTO auth.web_sessions(handle_hash, access_token, issuer, session_hash, expires_at)
                VALUES (:handle, :token, :issuer, :session_hash, :expires)
            """), {
                "handle": _digest(handle),
                "token": self.cipher.encrypt(token.encode("ascii")),
                "issuer": identity.issuer,
                "session_hash": _digest(identity.session_id),
                "expires": datetime.fromtimestamp(identity.expires_at, tz=timezone.utc),
            })
        return handle, identity.expires_at

    def web_identity(self, handle: str) -> Identity:
        if not OPAQUE_HANDLE.fullmatch(handle):
            raise InvalidIdentity()
        with self.database.transaction() as session:
            sealed = session.scalar(text("""
                SELECT access_token FROM auth.web_sessions
                WHERE handle_hash = :handle AND expires_at > now()
            """), {"handle": _digest(handle)})
        if sealed is None:
            raise InvalidIdentity()
        try:
            token = self.cipher.decrypt(sealed).decode("ascii")
        except InvalidToken:
            raise InvalidIdentity() from None
        return self.oidc.introspect(token, web=True)

    @contextmanager
    def transaction(self, identity: Identity, *, provision: bool = False) -> Iterator[Session]:
        with self.database.transaction() as session:
            account_id = self._account(session, identity, provision=provision)
            self.database.bind_actor(session, account_id)
            yield session

    def profile(self, identity: Identity, *, provision: bool = False) -> Profile:
        with self.transaction(identity, provision=provision) as session:
            row = session.execute(text("""
                SELECT p.account_id AS id, p.display_name, h.id AS personal_household_id
                FROM app.profiles p JOIN app.households h ON h.personal_owner = p.account_id
                WHERE p.account_id = app.actor()
            """)).mappings().one_or_none()
            if row is None:
                raise InvalidIdentity()
            return Profile.model_validate(row)

    def revoke_native(self, identity: Identity) -> None:
        with self.database.transaction() as session:
            self._revoke(session, identity.issuer, _digest(identity.session_id))

    def revoke_web(self, handle: str, flow: str) -> None:
        with self.database.transaction() as session:
            if OPAQUE_HANDLE.fullmatch(flow):
                session.execute(text("DELETE FROM auth.web_flows WHERE state_hash = :state"), {
                    "state": _digest(flow),
                })
            if OPAQUE_HANDLE.fullmatch(handle):
                row = session.execute(text("""
                    DELETE FROM auth.web_sessions WHERE handle_hash = :handle
                    RETURNING issuer, session_hash
                """), {"handle": _digest(handle)}).one_or_none()
                if row is not None:
                    self._revoke(session, row.issuer, row.session_hash)

    @staticmethod
    def _revoke(session: Session, issuer: str, session_hash: bytes) -> None:
        Accounts._lock_session(session, issuer, session_hash)
        session.execute(text("""
            INSERT INTO auth.revoked_sessions(issuer, session_hash)
            VALUES (:issuer, :hash) ON CONFLICT DO NOTHING
        """), {"issuer": issuer, "hash": session_hash})

    @staticmethod
    def _lock_session(session: Session, issuer: str, session_hash: bytes) -> None:
        session.execute(text("""
            SELECT pg_advisory_xact_lock(hashtextextended(:issuer || ':' || encode(:hash, 'hex'), 0))
        """), {"issuer": issuer, "hash": session_hash})

    @staticmethod
    def require_active(session: Session, identity: Identity, *, lock: bool = False) -> None:
        session_hash = _digest(identity.session_id)
        if lock:
            Accounts._lock_session(session, identity.issuer, session_hash)
        if identity.expires_at <= time.time() or session.scalar(text("""
            SELECT EXISTS (
                SELECT FROM auth.revoked_sessions WHERE issuer = :issuer AND session_hash = :hash
            )
        """), {"issuer": identity.issuer, "hash": session_hash}):
            raise InvalidIdentity()

    @staticmethod
    def _account(session: Session, identity: Identity, *, provision: bool) -> UUID:
        Accounts.require_active(session, identity)
        params = {"issuer": identity.issuer, "subject": identity.subject}
        if provision:
            query = text("SELECT auth.provision_account(:issuer, :subject, :name)")
            params["name"] = identity.display_name
        else:
            query = text("SELECT auth.resolve_account(:issuer, :subject)")
        account = session.scalar(query, params)
        if account is None:
            raise InvalidIdentity()
        return account
