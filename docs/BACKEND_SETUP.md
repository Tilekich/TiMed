# TiMed — локальный бэкенд, этап 3.1

Нужны Python 3.11+ и локальный PostgreSQL 17+. Команды ниже рассчитаны на
PowerShell и запуск из корня репозитория. Для локального подключения
используйте loopback и пароль SCRAM (`scram-sha-256` в `pg_hba.conf`).

## База и роли

Один раз на кластер выполните от администратора:

```powershell
psql -X -h 127.0.0.1 -U postgres -d postgres -v ON_ERROR_STOP=1 -f database/roles.sql
psql -X -h 127.0.0.1 -U postgres -d postgres -v ON_ERROR_STOP=1 -f database/catalog_role.sql
psql -X -h 127.0.0.1 -U postgres -d postgres -v ON_ERROR_STOP=1
```

В интерактивном `psql` задайте разные пароли через `\password`. Для уже
подготовленного кластера используйте существующие групповые роли и логины
с таким же разделением прав; новый `catalog_role.sql` нужен один раз до
`0005_catalog_api`. Для выдачи каталога предусмотрен [отдельный логин](CATALOG_API.md).

```sql
CREATE ROLE timed_owner LOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE timed_api LOGIN NOSUPERUSER NOBYPASSRLS;
\password timed_owner
\password timed_api
GRANT timed_runtime TO timed_api;
CREATE DATABASE timed_dev OWNER timed_owner;
REVOKE ALL ON DATABASE timed_dev FROM PUBLIC;
GRANT CONNECT ON DATABASE timed_dev TO timed_api;
```

`timed_owner` владеет объектами, включая функции `SECURITY DEFINER`.
`timed_api` получает права только через `timed_runtime`. Проверьте, что
`PUBLIC` не имеет `CREATE` в `public` (по умолчанию для новой PostgreSQL 17).

## Миграция и запуск

```powershell
cd backend
py -3.11 -m venv .venv
$python = '.\.venv\Scripts\python.exe'
& $python -m pip install -r requirements-test.txt
Copy-Item .env.example .env
# Заполните обе строки подключения в .env, используя разные логины.
& $python -m alembic upgrade head
& $python -m alembic current
& $python -m uvicorn timed.main:create_app --factory --host 127.0.0.1 --port 8000 --no-access-log
```

`.env` игнорируется Git; переменные процесса имеют приоритет. Спецсимволы
в URL-креденшалах кодируются percent-encoding. `sslmode=disable` допустим
только для `127.0.0.1` и `::1`. Для удалённой БД нужен `verify-full` и
доверенный CA (при необходимости `sslrootcert`); выдавайте
`TIMED_MIGRATION_DATABASE_URL` только процессу миграции.

| API | Результат |
|---|---|
| `GET /v1/health/live` | `200 {"status":"ok"}`; БД не опрашивается. |
| `GET /v1/health/ready` | `200 {"status":"ok"}` при подключении ограниченным логином к проверенной схеме. `503 {"status":"schema_incompatible"}` — схема другая, `503 {"status":"unavailable"}` — база недоступна. |

OpenAPI доступен по `/docs`. Текущую ревизию проверяйте командой `alembic current`.

### Проверка схемы

Сервер сверяет отпечаток схем `app`, `auth` и `sync`: таблицы, права, столбцы, ограничения,
триггеры, политики и тексты функций. В него входят также права на сами схемы. Объекты `catalog`, доступные
логину приложения, описаны так же подробно, вместе с текстами представлений. База должна иметь кодировку `UTF8`; локаль может быть любой, отпечаток от неё не зависит. Он работает только со схемой, с которой проверен, сейчас это
`0009_schedule`. На другой схеме он не готов, а любая запись в аптечку получает `503 schema_incompatible`
до изменений. Чтение и `/v1/health/live` продолжают работать.

Готовность проверяет схему заново: ответ никогда не старше запроса. Одновременные запросы делят одну проверку,
поэтому их число не умножает нагрузку на базу. Адрес открыт без входа, поэтому на прокси ограничьте его частоту
или оставьте доступным только балансировщику.

Запись использует подтверждение не старше 10 секунд. Поэтому меняйте схему и права только при остановленной
записи: в эти секунды сервер ещё полагается на прежнюю проверку.

Более новая схема не считается совместимой автоматически. Прогоните полный набор тестов этой версии сервера на
новой схеме, получите её отпечаток и добавьте его в `TIMED_TESTED_SCHEMA_CONTRACTS`:

```powershell
& $python -m timed.schema_contract
```

Запускайте команду с `TIMED_DATABASE_URL` логина приложения: права входят в отпечаток.

Ревизия `0001_postgresql_v1` применяет утверждённый SQL из
`database/schema.sql` без его `BEGIN`/`COMMIT` и создания глобальных ролей.
Этот файл неизменяем: последующие изменения добавляются новыми ревизиями.
Запускайте Alembic одним процессом. Откат ниже удаляет схемы приложения со всеми
данными и зависимыми объектами, сохраняя кластерные роли. Проверяйте его
только на одноразовой базе; после `base` служебная таблица Alembic пуста.

```powershell
& $python -m alembic downgrade base
& $python -m alembic upgrade head
```

## Автоматические тесты

`& $python -m pytest -q` запускает проверки конфигурации и отказа БД. Для
обязательных интеграционных сценариев создайте отдельную пустую БД:

```sql
CREATE DATABASE timed_test_foundation OWNER timed_owner;
REVOKE ALL ON DATABASE timed_test_foundation FROM PUBLIC;
GRANT CONNECT ON DATABASE timed_test_foundation TO timed_api;
```

```powershell
$env:TIMED_TEST_MIGRATION_DATABASE_URL = 'postgresql+psycopg://timed_owner:REPLACE_ME@127.0.0.1:5432/timed_test_foundation?sslmode=disable'
$env:TIMED_TEST_DATABASE_URL = 'postgresql+psycopg://timed_api:REPLACE_ME@127.0.0.1:5432/timed_test_foundation?sslmode=disable'
& $python -m pytest -q
```

Если обе переменные отсутствуют, интеграционные тесты пропускаются.
Для запуска нужны обе переменные, loopback, явный порт и префикс
`timed_test_` в имени базы.
Они проверяют атомарность сбоя установки, 37 базовых таблиц, повторный запуск
миграции и её откат. Синтетические записи удаляются при откате до `base`.

В коде `Database.transaction()` владеет `COMMIT`/`ROLLBACK` и закрепляет
соединение на всю операцию. `actor_id` — внутренний UUID, который будущий
слой авторизации передаёт после проверки идентичности; health-check
работает без него. Тесты проверяют RLS для разных групп, читателя и
отозванного членства, очистку контекста, в том числе после отмены SQL
по `statement_timeout`, и две одновременно занятые сессии пула. Отмена
SQL по тайм-ауту не означает автоматическую отмену синхронного обработчика
при отключении HTTP-клиента.

## Проверки для следующих этапов

- **TLS PostgreSQL — проверен локально, не в окружении размещения.** На одноразовом сервере с
  `verify-full` принят верный сертификат; чужой центр сертификации, другое имя хоста, просроченный
  сертификат, отсутствующий файл центра и сервер без TLS отклонены. Перед выпуском повторить с настоящими
  сертификатами и именами.
- **Авторизация API:** вход, профиль и отзыв сессий реализованы на этапе
  3.2. [Настройка Keycloak и проверки](AUTHENTICATION.md).
- **Отзыв доступа через API и синхронизацию — не проверен сквозным тестом.**
  После появления этих маршрутов проверить, что уже выданная сессия
  перестаёт получать данные группы и отправлять команды, а синхронизация
  прекращает выдачу дельт и очищает локальную проекцию после повторного
  подключения. Проверка отзыва членства на уровне PostgreSQL и реального
  пула пройдена на этапе 3.1.
