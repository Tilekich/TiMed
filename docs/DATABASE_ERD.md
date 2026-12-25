# TiMed — ER-диаграммы

Логическое представление [DDL](../database/schema.sql). Префиксы `ingest`, `catalog`, `app`, `sync` опущены; `gtin_conflicts` — `catalog.conflicts`, `sync_conflicts` — `sync.conflicts`. Для читаемости повторяющиеся служебные поля и некоторые составные ключи показаны только в SQL. Пунктир означает неидентифицирующую связь. Публикация и правила доступа — [в описании](DATABASE_DESIGN.md).

## Реестры, состав и упаковка

```mermaid
erDiagram
    sources ||--o{ imports : snapshots
    imports ||--o{ records : rows
    records ||--o| staging : parsed
    records ||..o{ products : basis
    forms o|..o{ products : form
    products ||--o{ trade_names : names
    records ||..o{ trade_names : evidence
    products ||--o{ composition : ingredients
    substances ||--o{ composition : component
    records ||..o{ composition : evidence
    units o|..o{ composition : numerator
    units o|..o{ composition : denominator
    products ||--o{ packages : presentations
    units o|..o{ packages : size_unit
    records ||..o{ packages : basis
    products o|..o{ products : supersedes
    packages o|..o{ packages : supersedes
    packages ||--o{ package_sources : supported_by
    records ||--o{ package_sources : supplies
    package_sources ||--o{ package_makers : evidence
    manufacturers ||--o{ package_makers : role
    products ||--o{ registrations : registered_product
    records ||--o{ registrations : registration_evidence
    package_sources o|..o{ registrations : optional_package_scope
    package_sources {
        uuid package_id PK
        uuid record_id PK
        text dosage_text
        text dosage_method
        text dosage_normalized_by_source
        text primary_description
        numeric secondary_quantity
        text package_level
        boolean is_active
    }
    registrations {
        uuid id PK
        uuid product_id FK
        uuid package_id FK
        uuid record_id FK
        text country
        text source_status
        date valid_from
        date valid_to
    }
    records {
        uuid id PK
        uuid import_id FK
        text row_locator
        jsonb raw
    }
    packages {
        uuid id PK
        uuid product_id FK
        numeric size_value
        text size_unit FK
    }
```

## Код, конфликт и вердикт

```mermaid
erDiagram
    gtin_cases ||--o{ claims : observations
    package_sources ||--o{ claims : evidence
    gtin_cases ||--o{ gtin_conflicts : discrepancies
    gtin_conflicts ||--o{ conflict_claims : includes
    claims ||--o{ conflict_claims : participates
    gtin_cases ||--o{ reviews : decisions
    claims o|..o{ reviews : selected
    gtin_conflicts {
        uuid id PK
        text gtin FK
        text category
        text analysis_version
        text snapshot_fingerprint
        jsonb evidence
    }
    gtin_cases {
        text gtin PK
        bigint revision
    }
    claims {
        uuid id PK
        text gtin FK
        text market
        uuid package_id FK
        uuid record_id FK
        text raw_code
    }
    reviews {
        uuid id PK
        text gtin FK
        text market
        bigint revision
        text decision
        uuid selected_claim FK
    }
```

## Группа, запас, расписание и покупки

```mermaid
erDiagram
    accounts ||--o| profiles : settings
    accounts ||--o{ members : joins
    households ||--o{ members : permissions
    households ||--o{ cabinets : owns
    cabinets ||--o{ places : contains
    places ||--o{ batches : stores
    packages o|..o{ batches : optional_match
    members o|..o{ batches : confirms_expiry
    units ||..o{ batches : stock_unit
    members ||--o{ plans : subject
    households ||--o{ items : defines
    units ||--o{ items : counted_in
    items ||--o{ plans : scheduled
    items ||--o{ batches : stocked
    plans {
        uuid id PK
        uuid item_id FK
        uuid for_account FK
        text visibility
    }
    plans ||--o{ slots : times
    slots ||--o{ occurrences : scheduled
    occurrences o|..o{ movements : debits
    occurrences ||--o{ intake_events : history
    slots ||--o| transferred_slots : origin
    transferred_slots ||--o{ prior_intakes : counted_before
    batches ||--o{ movements : ledger
    movements o|..o| movements : reverses
    households ||--o{ receipts : imports
    receipts ||--o{ receipt_items : lines
    packages o|..o{ receipt_items : optional_match
    receipt_items o|..o{ movements : purchases
    batches {
        uuid id PK
        uuid household_id FK
        uuid place_id FK
        uuid item_id FK
        uuid package_id FK
        date expires_on
        text expiry_precision
        numeric balance
        bigint version
    }
    movements {
        uuid id PK
        uuid batch_id FK
        uuid occurrence_id FK
        uuid command_id FK
        numeric delta
        uuid reverses FK
    }
```

## Синхронизация

```mermaid
erDiagram
    members ||--o{ commands : sends
    commands ||--o| sync_conflicts : rejected_version
    commands ||--o{ movements : produces
    households ||--o{ changes : cursor_order
    changes {
        uuid household_id PK
        bigint cursor PK
        text entity
        uuid entity_id
        bigint version
        text kind
    }
```

`changes.entity` + `entity_id` указывают на объект по типу, без универсального FK. Записи создают триггеры таблиц аптечки. Курсы и отметки не содержат медицинских назначений из общего справочника: их данные вводит пользователь.
