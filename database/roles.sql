-- Run once per cluster as a cluster administrator, before Alembic.
-- These roles are shared by databases, and outlive any one migration.
BEGIN;
CREATE ROLE timed_runtime NOLOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE timed_privacy NOLOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE timed_import NOLOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE timed_review NOLOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE timed_publish NOLOGIN NOSUPERUSER NOBYPASSRLS;
COMMIT;
