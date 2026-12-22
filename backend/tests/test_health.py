import socket

import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr, ValidationError

from timed.config import Settings, database_url
from timed.main import create_app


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
