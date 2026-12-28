from pathlib import Path
from typing import Annotated, Literal

from pydantic import Field, SecretStr, StringConstraints, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict
from sqlalchemy.engine import URL, make_url
from sqlalchemy.exc import ArgumentError

ENV_FILE = Path(__file__).resolve().parents[1] / ".env"
LOOPBACK_IPS = {"127.0.0.1", "::1"}


def database_url(value: SecretStr) -> URL:
    try:
        url = make_url(value.get_secret_value())
    except (ArgumentError, ValueError):
        raise ValueError("Expected a PostgreSQL URL using postgresql+psycopg") from None
    if (
        url.drivername != "postgresql+psycopg"
        or not all((url.host, url.username, url.password, url.database))
        or "/" in url.host
        or "," in url.host
        or set(url.query) - {"sslmode", "sslrootcert"}
        or any(not isinstance(item, str) for item in url.query.values())
    ):
        raise ValueError("Expected a single TCP PostgreSQL host, database and credentials")
    sslmode = url.query.get("sslmode", "verify-full")
    if sslmode == "disable" and url.host in LOOPBACK_IPS:
        return url.update_query_dict({"hostaddr": url.host, "gssencmode": "disable"})
    if sslmode != "verify-full":
        raise ValueError("Use sslmode=verify-full outside explicit loopback IPs")
    return url.update_query_dict({"sslmode": "verify-full", "gssencmode": "disable"})


def _validate_url(value: SecretStr) -> SecretStr:
    database_url(value)
    return value


class DatabaseSettings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="TIMED_", env_file=ENV_FILE, env_file_encoding="utf-8",
        extra="ignore", hide_input_in_errors=True,
    )

    connect_timeout_seconds: int = Field(default=5, ge=2, le=60)


class Settings(DatabaseSettings):
    database_url: SecretStr
    pool_size: int = Field(default=5, ge=1)
    pool_timeout_seconds: int = Field(default=3, ge=1)
    statement_timeout_ms: int = Field(default=3000, ge=1)
    auth_enabled: bool = False
    schedule_mode: Literal["off", "read_only", "on"] = "off"
    legacy_import_enabled: bool = False
    legacy_cutover_origin: str | None = None
    legacy_archive_retention_days: int | None = Field(default=None, ge=1, le=3650)
    catalog_database_url: SecretStr | None = None
    # Digests of later schemas that this exact server version has been tested with, as a JSON list.
    tested_schema_contracts: frozenset[Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{64}$")]] = frozenset()

    validate_url = field_validator("database_url")(_validate_url)

    @field_validator("catalog_database_url")
    @classmethod
    def validate_catalog_url(cls, value: SecretStr | None) -> SecretStr | None:
        return _validate_url(value) if value is not None else None


class MigrationSettings(DatabaseSettings):
    migration_database_url: SecretStr

    validate_url = field_validator("migration_database_url")(_validate_url)
