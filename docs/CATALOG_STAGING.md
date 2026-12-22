# TiMed — закрытый импорт в staging, этап 3.3

Этап реализует оставшийся пункт [основы сервера](DEVELOPMENT_ROADMAP.md):
проверяемую и повторяемую доставку снимков в `ingest`. CLI не регистрирует
медицинские карточки, не нормализует данные и не публикует каталог. Сырые
региональные снимки, старые данные Web и синхронизация в этом прогоне не
используются.

## Права и запуск

Подготовьте локальную PostgreSQL по [инструкции](BACKEND_SETUP.md) и
примените `alembic upgrade head`. В отдельной тестовой БД создайте логин
импорта от администратора. Роль `timed_import` уже создана `database/roles.sql`.

```sql
CREATE ROLE timed_stager LOGIN NOSUPERUSER NOBYPASSRLS;
\password timed_stager
GRANT timed_import TO timed_stager;
GRANT CONNECT, TEMPORARY ON DATABASE timed_dev TO timed_stager;
```

Источник регистрируется владельцем БД заранее после проверки прав на
хранение и происхождения архива. Пример только для синтетических данных:

```sql
INSERT INTO ingest.sources(code, origin, distribution)
VALUES ('synthetic', 'Local test fixture', 'restricted');
```

Передайте пароли через локальное окружение или защищённое хранилище.
`TIMED_STAGING_DATABASE_URL` использует `timed_stager`, а не владельца и
не логин API. Учётные данные импортёра не передаются процессу FastAPI.
Файлы снимков, открытые данные журналов PostgreSQL и временная копия
должны оставаться в закрытом контуре. Для временной копии настройте
`TEMP`/`TMP` (Windows) или `TMPDIR` (POSIX) на защищённый каталог вне Git.

```powershell
cd backend
$python = '.\.venv\Scripts\python.exe'
& $python -m timed.ingest --manifest 'C:\private\manifest.json' --snapshot 'C:\private\snapshot.ndjson'
```

## Контракт подготовленного снимка

- Манифест JSON: `format_version: 1`, `source_code`, `parser_version`,
  `file_sha256` (64 строчные hex-цифры), `row_count`, `fetched_at`
  (время с зоной). Дополнительно: `upstream_sha256`, `published_on`,
  `source_version`. Парсер источника готовит стабильный снимок и манифест
  по [плану миграции](DATA_MIGRATION_PLAN.md#1-контроль-входа).
- NDJSON в UTF-8: по объекту на строку с `relation_name`, `row_locator`
  и объектом `raw`; `external_id` необязателен. `row_locator` — стабильная
  координата в исходной таблице или снимке. Ключи JSON и координаты в
  рамках отношения не дублируются. Пример строки:

  ```json
  {"relation_name":"synthetic_fixture","row_locator":"1","external_id":null,"raw":{"label":"Synthetic fixture","amount":0.125,"metadata":null}}
  ```

- Получите `file_sha256` от файла целиком: `(Get-FileHash 'C:\private\snapshot.ndjson' -Algorithm SHA256).Hash.ToLowerInvariant()`.
  Точные байты сохраняются в закрытом исходном архиве. В БД сырой объект
  хранится в JSONB; его отдельный SHA-256 считается по текстовой форме
  JSONB PostgreSQL 17, независимо от порядка ключей входного JSON.

CLI проверяет снимок до записи, связывает его с источником, хешем и
версией парсера, затем пакетно использует `COPY` во временную таблицу.
Транзакция пакета блокирует строку импорта и фиксирует `records`, `staging`
и контрольную точку вместе. При повторе уже сохранённые строки сверяются
по идентификаторам, координатам и хешам. При сбое пакет откатывается;
достаточно повторить ту же команду с теми же файлами. Размер пакета
можно менять между запусками (`--batch-size`, от 1 до 256).

`counts.staging_loader` показывает процесс приёма (`loading`, `failed`,
`complete`); при ошибке сохраняется только технический код. Этот статус
не меняет `ingest.imports.state='staging'` и не означает проверки либо
публикации. Строки staging остаются `new`, даже после успешного приёма.
CLI выводит только UUID импорта и счётчики строк. Изменять исходный файл,
искать строки в открытых логах или повторно использовать ID после правки
манифеста не требуется. При изменении снимка или правил подготовки
используйте новый файловый хеш или версию парсера соответственно.

## Проверки

Для `tests/test_staging.py` используйте одноразовую БД и тестовые URL из
`BACKEND_SETUP.md`. Отдельно выдайте `timed_stager` права `CONNECT, TEMPORARY`
на `timed_test_foundation` и задайте `TIMED_TEST_STAGING_DATABASE_URL`.
Тесты проверяют отказ при неверном хеше, откат пакета и продолжение,
параллельные прогоны, повтор без дублей, баланс `records`/`staging`, точные
десятичные значения и запрет чтения сырья логином API.

Для проверки резервной копии создайте отдельную пустую БД `timed_test_restore`
с тем же владельцем и выдайте `timed_stager` те же права подключения и
временных таблиц. Укажите `TIMED_TEST_RESTORE_DATABASE_URL` владельца этой
базы и `TIMED_TEST_PG_BIN` с исполняемыми `pg_dump` и `pg_restore` PostgreSQL 17.
Тест восстанавливает синтетическую копию, сверяет записи и хеши, повторяет
импорт без дублей и откатывает схему в тестовых БД.
