-- Run once as cluster administrator before Alembic revision 0005_catalog_api.
CREATE ROLE timed_catalog_read NOLOGIN NOSUPERUSER NOBYPASSRLS;
