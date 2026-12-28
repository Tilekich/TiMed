import socket
from concurrent.futures import ThreadPoolExecutor
from threading import Event, Lock
from time import monotonic, sleep

import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr, ValidationError

from timed import schema_contract
from timed.config import Settings, database_url
from timed.health import Readiness
from timed.main import create_app
from timed.schema_contract import SchemaContract


@pytest.mark.parametrize(
    "suffix",
    [
        "db.example/timed?sslmode=disable",
        "db.example/timed?sslmode=require",
        "127.0.0.1/timed?sslmode=disable&hostaddr=192.0.2.1",
        "127.0.0.1/timed?sslmode=disable&sslmode=verify-full",
    ],
)
def test_rejects_unverified_or_ambiguous_connections(suffix):
    with pytest.raises(ValidationError) as error:
        Settings(database_url=f"postgresql+psycopg://api:synthetic-secret@{suffix}")
    assert "synthetic-secret" not in str(error.value)


def test_defaults_to_verified_tls_and_decodes_credentials():
    url = database_url(SecretStr("postgresql+psycopg://api:test%40value@db.example/timed"))
    assert url.password == "test@value"
    assert url.query["sslmode"] == "verify-full"


def test_health_when_database_refuses_connections():
    with socket.socket() as reserved_socket:
        reserved_socket.bind(("127.0.0.1", 0))
        port = reserved_socket.getsockname()[1]
        settings = Settings(
            database_url=f"postgresql+psycopg://api:synthetic-secret@127.0.0.1:{port}/timed?sslmode=disable",
            connect_timeout_seconds=2,
            auth_enabled=False,
        )
        with TestClient(create_app(settings)) as client:
            live = client.get("/v1/health/live")
            ready = client.get("/v1/health/ready")
            assert live.status_code == 200
            assert live.json() == {"status": "ok"}
            assert ready.status_code == 503
            assert ready.json() == {"status": "unavailable"}


class ObservedLock:
    """Tells how many threads have reached it, so the test need not guess with a pause."""
    def __init__(self):
        self.lock, self.reached, self.counting = Lock(), 0, Lock()

    def __enter__(self):
        with self.counting:
            self.reached += 1
        self.lock.acquire()

    def __exit__(self, *_):
        self.lock.release()


def test_simultaneous_questions_share_one_check_that_is_not_older_than_they_are():
    readiness, entered, release, checks = Readiness(), Event(), Event(), []
    readiness._lock = lock = ObservedLock()

    def check():
        checks.append(None)
        entered.set()
        assert release.wait(20)
        return f"check {len(checks)}"

    with ThreadPoolExecutor(9) as pool:
        first = pool.submit(readiness.status, check)
        assert entered.wait(20)
        late = [pool.submit(readiness.status, check) for _ in range(8)]
        deadline = monotonic() + 20
        while lock.reached < 9 and monotonic() < deadline:
            sleep(0.001)
        assert lock.reached == 9
        release.set()
        assert first.result() == "check 1"
        # The first check may have read the schema before a change, so the others do not rely on it.
        assert {row.result() for row in late} == {"check 2"}
    assert readiness.status(check) == "check 3"


def test_a_check_that_broke_is_not_an_answer():
    readiness = Readiness()
    with pytest.raises(ZeroDivisionError):
        readiness.status(lambda: 1 / 0)
    assert readiness.status(lambda: "ok") == "ok"


def test_confirmation_withdrawn_by_another_thread_is_not_an_error(monkeypatch):
    class Contested(SchemaContract):
        """Every second reading finds that another thread has withdrawn the confirmation."""
        readings = 0

        @property
        def confirmed_at(self):
            self.readings += 1
            return monotonic() if self.readings % 2 else None

        @confirmed_at.setter
        def confirmed_at(self, value):
            pass

    monkeypatch.setattr(schema_contract, "digest", lambda session: "synthetic")
    contract = Contested(frozenset({"synthetic"}))
    assert all(contract.holds(None) for _ in range(4))
