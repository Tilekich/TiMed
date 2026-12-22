# TiMed — авторизация и аккаунты, этап 3.2

TiMed использует самостоятельно размещаемый **Keycloak / OpenID Connect**
и Authorization Code + PKCE (S256). Web использует конфиденциальный клиент,
Android и iOS — разные публичные клиенты в системном браузере. Пароли и
страницы регистрации остаются в Keycloak. Управляемая подписка не требуется:
локально достаточно JVM, а при размещении потребуются ресурсы сервера,
обновления, резервные копии и администрирование.

## Запуск локально

Подготовьте PostgreSQL, окружение Python и примените `alembic upgrade head`
по [инструкции бэкенда](BACKEND_SETUP.md). Понадобятся Keycloak **26.8.4**,
JDK 21 и OpenSSL. Сгенерируйте локальный сертификат вне репозитория; один
сертификат для двух портов годится только в этом одноразовом окружении.
Команды PowerShell, из корня проекта:

```powershell
$tls = New-Item -ItemType Directory -Force "$env:LOCALAPPDATA\Temp\timed-auth-tls"
openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 2 `
  -subj '/CN=TiMed local authentication' -addext 'subjectAltName=IP:127.0.0.1' `
  -keyout "$tls\localhost.key" -out "$tls\localhost.crt"

# Укажите каталог распакованного Keycloak. Пароль временного администратора
# передайте через KC_BOOTSTRAP_ADMIN_PASSWORD только при первом запуске.
$Keycloak = 'C:\local\keycloak-26.8.4'
$env:KC_BOOTSTRAP_ADMIN_USERNAME = 'timed-test-admin'
New-Item -ItemType Directory -Force "$Keycloak\data\import"
Copy-Item backend/keycloak/timed-realm.json "$Keycloak\data\import"
& "$Keycloak\bin\kc.bat" start --db=dev-mem --cache=local --http-enabled=false `
  --http-host=127.0.0.1 --hostname=https://127.0.0.1:8444 --https-port=8444 --import-realm `
  --https-certificate-file="$tls\localhost.crt" --https-certificate-key-file="$tls\localhost.key"
```

В консоли `https://127.0.0.1:8444/admin/` получите сгенерированный секрет
`Clients → timed-web → Credentials`. Для браузера доверьте локальному
сертификату в изолированном профиле или используйте локальный доверенный CA.
Настройте `backend/.env` по примеру: `TIMED_AUTH_ENABLED=true`, секрет
`TIMED_AUTH_WEB_CLIENT_SECRET`, путь к сертификату `TIMED_AUTH_CA_FILE`,
ключ `TIMED_AUTH_SESSION_KEY`. Сгенерируйте ключ стандартной библиотекой
Fernet и сохраните только в локальной конфигурации или хранилище секретов.
При включённой авторизации неверная конфигурация блокирует запуск.

```powershell
cd backend
$python = '.\.venv\Scripts\python.exe'
& $python -c 'from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())'
& $python -m uvicorn timed.main:create_app --factory --host 127.0.0.1 --port 8443 `
  --ssl-certfile "$tls\localhost.crt" --ssl-keyfile "$tls\localhost.key" --no-access-log
```

В логах приложения и прокси исключите query string OIDC callback,
`Authorization`, cookies и тела запросов к провайдеру. Демонстрационный realm
с саморегистрацией, без проверки почты и с БД в памяти предназначен только для
синтетических данных. Перед внешним запуском настройте постоянное хранилище
Keycloak, HTTPS с проверяемой цепочкой, защиту от автоматических регистраций,
лимиты запросов входа и политику подтверждения почты. Email не используется
для связывания аккаунтов TiMed.

## API

| Маршрут | Поведение |
|---|---|
| `GET /v1/auth/register`, `GET /v1/auth/login` | Начать Web-авторизацию через Keycloak. Callback проверяет одноразовый `state`, PKCE, issuer и подписанный ID token с `nonce`. |
| `POST /v1/auth/session` | После нативного OIDC-входа принять `Authorization: Bearer …` и создать или вернуть профиль. Нативная регистрация идёт в системном браузере через Keycloak; после неё используется тот же маршрут. |
| `GET /v1/me` | Получить внутренний ID, отображаемое имя и ID личной группы. Web использует HttpOnly/Secure/SameSite cookie, нативные клиенты — Bearer. |
| `POST /v1/auth/logout` | Отозвать текущий сеанс Keycloak для TiMed. Web проверяет точный `Origin`, удаляет cookie и перенаправляет на выход Keycloak (провайдер может запросить подтверждение). Нативный клиент получает 204, удаляет токены из защищённого хранилища и завершает сессию у провайдера через OIDC SDK. |

Мобильные redirect URI в примере — зарезервированные заглушки. При
интеграции зарегистрируйте точные HTTPS App Links и Universal Links.
Приложения не реализованы и устройства не тестировались.

При первой проверенной идентичности `(issuer, sub)` одна транзакция создаёт
аккаунт, профиль, личную группу, членство владельца и аптечку. Повтор и
параллельный вход используют тот же аккаунт. На защищённых запросах TiMed
через TLS выполняет introspection и проверяет issuer, назначение API,
исходный клиент, тип и срок токена (не больше часа от выдачи). При отказе
провайдера возвращается 503.
Затем в той же транзакции PostgreSQL проверяет локальный отзыв, разрешает
только активный аккаунт и связывает его UUID с RLS перед чтением профиля.
Клиентский UUID игнорируется.

Web access token хранится на сервере в зашифрованном виде до истечения
срока. В cookie только непрозрачный идентификатор. Web refresh token не
хранится: по истечении access token повторите OIDC-вход. Отзыв действует
для всех токенов той же сессии провайдера в TiMed; другие сессии аккаунта
не затрагиваются. Web-выход также аннулирует ещё не использованный запрос
входа. Для блокировки аккаунта оператор отключает его в Keycloak
и отзывает сессии; локальный `disabled_at` дополнительно запрещает доступ
даже с действующим токеном. Операции, уже начатые до фиксации отзыва, могут
завершиться. Хеши отозванных сессий сохраняются, пока не утверждён регламент
очистки с учётом максимального срока SSO.

Миграция `0002_authentication` добавляет схему `auth` и узкие функции
`SECURITY DEFINER` с закреплённым `search_path`, сохраняя исходные таблицы
и политики. Откат до `0001_postgresql_v1` удаляет Web-сессии и журнал
локальных отзывов, но сохраняет аккаунты и личные аптечки. Перед повторным
включением авторизации после отката необходимо отозвать старые сессии у
провайдера.

## Проверки

Тесты `pytest` с одноразовой PostgreSQL проверяют подмену токенов и ID
token, истечение, недоступность провайдера, CSRF, параллельную регистрацию,
отзыв, RLS и повторное использование соединения. Синтетический провайдер
не заменяет сетевую проверку реального Keycloak.

Для `tests/test_keycloak.py` нужен **отдельный realm в памяти** на указанном
локальном HTTPS-адресе. До запуска в копии файла импорта для `timed-android`
укажите единственный `redirectUris`: `http://127.0.0.1:8766/callback`, а в
`attributes` — `"access.token.lifespan": "12"`. Callback нативного теста
перехватывает сам тест. Другие параметры realm не меняются. При наличии
тестовых URL PostgreSQL задайте путь к CA и пароль временного администратора
в переменных `TIMED_TEST_KEYCLOAK_CA_FILE` и
`TIMED_TEST_KEYCLOAK_ADMIN_PASSWORD`. Тест создаёт синтетического пользователя
и удаляет его; административный вход из теста не используется API TiMed.

Отдельно остаются проверка TLS между TiMed и PostgreSQL и сквозной отзыв
доступа к синхронизации после реализации маршрутов синхронизации.
