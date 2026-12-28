from contextlib import ExitStack, asynccontextmanager
from ssl import create_default_context

import httpx2
from anyio import CapacityLimiter
from fastapi import FastAPI

from timed.auth.oidc import AuthSettings, InvalidIdentity, OIDC, ProviderUnavailable
from timed.auth.routes import invalid_identity_response, router as auth_router, unavailable_response
from timed.auth.service import Accounts
from timed.catalog import router as catalog_router
from timed.config import Settings
from timed.db import Database
from timed.health import Readiness, router as health_router
from timed.inventory.routes import router as inventory_router
from timed.inventory.schedule_routes import router as schedule_router
from timed.legacy_import import MAX_PARALLEL_SUBMISSIONS, router as legacy_import_router
from timed.legacy_cutover import router as legacy_cutover_router
from timed.legacy_schedule import router as legacy_schedule_router
from timed.schema_contract import SchemaContract


def create_app(
    settings: Settings | None = None,
    *,
    auth_settings: AuthSettings | None = None,
    oidc_transport: httpx2.BaseTransport | None = None,
) -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI):
        config = settings if settings is not None else Settings()
        with ExitStack() as resources:
            database = Database(config)
            resources.callback(database.close)
            app.state.database = database
            app.state.schema_contract = SchemaContract(config.tested_schema_contracts)
            app.state.readiness = Readiness()
            app.state.schedule_mode = config.schedule_mode
            app.state.legacy_import_enabled = config.legacy_import_enabled
            app.state.legacy_cutover_origin = config.legacy_cutover_origin
            app.state.legacy_archive_retention_days = config.legacy_archive_retention_days
            app.state.legacy_import_limiter = CapacityLimiter(MAX_PARALLEL_SUBMISSIONS)
            app.state.catalog_database = None
            if config.catalog_database_url is not None:
                catalog_database = Database(config, catalog=True)
                resources.callback(catalog_database.close)
                app.state.catalog_database = catalog_database
            app.state.accounts = None
            if config.auth_enabled:
                provider_config = auth_settings if auth_settings is not None else AuthSettings()
                verify = (
                    create_default_context(cafile=str(provider_config.ca_file))
                    if provider_config.ca_file is not None else True
                )
                http = resources.enter_context(httpx2.Client(
                    timeout=5, follow_redirects=False, trust_env=False, transport=oidc_transport,
                    verify=verify,
                ))
                app.state.accounts = Accounts(database, OIDC(provider_config, http))
            yield

    app = FastAPI(title="TiMed", version="0.1.0", lifespan=lifespan)
    app.include_router(health_router)
    app.include_router(auth_router)
    app.include_router(catalog_router)
    app.include_router(inventory_router)
    app.include_router(schedule_router)
    app.include_router(legacy_import_router)
    app.include_router(legacy_cutover_router)
    app.include_router(legacy_schedule_router)
    app.add_exception_handler(InvalidIdentity, invalid_identity_response)
    app.add_exception_handler(ProviderUnavailable, unavailable_response)
    return app
