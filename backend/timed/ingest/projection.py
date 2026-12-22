import re
import unicodedata
from dataclasses import dataclass, field
from datetime import date, datetime
from decimal import Decimal
from uuid import UUID, uuid5

VERSION = "catalog-v1"
_FORMS = UUID("fab9b746-9d69-4828-ac25-df65f2faa2d6")
_COUNTRIES = {
    "россия": "RU", "российская федерация": "RU", "russian federation": "RU", "russia": "RU",
    "кыргызстан": "KG", "кыргызская республика": "KG", "kyrgyzstan": "KG",
}
_DOSE = re.compile(r"([0-9]+(?:[.,][0-9]+)?)\s*(мкг|мг|г|мл|mcg|mg|g|ml)", re.IGNORECASE)
_NUMBERED_WEB_PACK = re.compile(r"([1-9][0-9]*)\s+(таблеток|капсул|флаконов|пакетиков|шт\.?)", re.IGNORECASE)


def entity_id(record_id: UUID, kind: str) -> UUID:
    return uuid5(record_id, f"{VERSION}:{kind}")


def label(value: object) -> str | None:
    return (value.strip() or None) if isinstance(value, str) else None


def reported(value: object) -> str | None:
    return value if label(value) is not None else None


def comparison_text(value: object) -> str | None:
    if isinstance(value, (int, Decimal)) and not isinstance(value, bool):
        value = str(value)
    normalized = label(value)
    if normalized is None:
        return None
    return " ".join(unicodedata.normalize("NFKC", normalized).casefold().split())


def parse_gtin(value: object, *, allow_ean8: bool = False) -> tuple[str | None, str | None, str | None]:
    """Return reported digits, canonical key, and a machine-readable issue."""
    if value is None or (isinstance(value, str) and not value.strip()):
        return None, None, "missing_gtin"
    if not isinstance(value, str):
        return None, None, "non_text_gtin"
    digits = re.sub(r"[\t\n\r\f\v -]+", "", unicodedata.normalize("NFKC", value))
    if not re.fullmatch(r"(?:[0-9]{8}|[0-9]{12,14})", digits) or not int(digits):
        return None, None, "invalid_gtin_format"
    if sum(int(digit) * (3 if i % 2 else 1) for i, digit in enumerate(reversed(digits))) % 10:
        return digits, None, "invalid_gtin_check_digit"
    if len(digits) == 8 and not allow_ean8:
        return digits, None, "unknown_eight_digit_symbology"
    return digits, digits.zfill(14), None


def _calendar_date(value: object) -> date | None:
    text = label(value)
    if text is None:
        return None
    try:
        if len(text) == 10:
            return date.fromisoformat(text)
        # The registry's calendar date is local to the source, without UTC conversion.
        return datetime.fromisoformat(text).date()
    except ValueError:
        return None


def _positive_qty(value: object) -> Decimal | None:
    if isinstance(value, bool) or not isinstance(value, (Decimal, int, float)):
        return None
    amount = Decimal(str(value))
    if not amount.is_finite() or not 0 < amount < 10**15 or amount != round(amount, 6):
        return None
    return amount


def _active(value: object) -> bool | None:
    return bool(value) if type(value) is int and value in (0, 1) else None


@dataclass
class Projection:
    record_id: UUID
    parsed: dict = field(default_factory=lambda: {"version": VERSION})
    issues: list[dict[str, str]] = field(default_factory=list)
    entities: dict[str, list[dict]] = field(default_factory=dict)
    state: str = "linked"

    def add(self, table: str, **values) -> None:
        self.entities.setdefault(table, []).append(values)

    def issue(self, code: str, path: str, *, quarantine: bool = False) -> None:
        self.issues.append({"code": code, "path": path})
        if quarantine:
            self.state = "quarantine"


def _product(result: Projection, source: str, raw: dict, form_field: str, names: list[tuple]) -> UUID | None:
    if not any(label(raw.get(name)) for name, _ in names):
        result.issue("missing_trade_name", names[0][0], quarantine=True)
        return None
    product = entity_id(result.record_id, "product")
    form = label(raw.get(form_field))
    form_id = uuid5(_FORMS, f"{source}:{form}") if form is not None else None
    if form_id is not None:
        result.add("forms", id=form_id, label=form)
    kind = "medicine" if source in {"kg", "ru"} else None
    if source == "web" and comparison_text(raw.get("category")) == "бад":
        kind = "supplement"
    result.add("products", id=product, kind=kind, form_id=form_id, basis_record=result.record_id)
    seen: set[tuple[str, str | None]] = set()
    for name, locale in names:
        value = label(raw.get(name))
        if value and (value, locale) not in seen:
            result.add("trade_names", id=entity_id(result.record_id, f"name:{name}"), product_id=product,
                       label=value, locale=locale, is_alias=False, record_id=result.record_id)
            seen.add((value, locale))
    if source == "web" and isinstance(raw.get("aliases"), list):
        for index, alias in enumerate(raw["aliases"]):
            value = label(alias)
            if value and (value, None) not in seen:
                result.add("trade_names", id=entity_id(result.record_id, f"alias:{index}"), product_id=product,
                           label=value, locale=None, is_alias=True, record_id=result.record_id)
                seen.add((value, None))
    result.parsed["product_id"] = str(product)
    result.parsed["product_fields"] = {
        "names": [name for name, _ in names],
        "form": form_field,
        **({"aliases": "aliases", "kind": "category"} if source == "web" else {"inn_observation": "inn"}),
    }
    return product


def _registration(result: Projection, raw: dict, source: str, product: UUID, package: UUID | None) -> None:
    number = label(raw.get("registration_number"))
    if number is None:
        return
    from_path = "registration_date" if source == "kg" else "registration_date_raw"
    to_path = "registration_expiration_date"
    start, end = _calendar_date(raw.get(from_path)), _calendar_date(raw.get(to_path)) if source == "kg" else None
    if (label(raw.get(from_path)) and start is None) or (source == "kg" and label(raw.get(to_path)) and end is None):
        result.issue("invalid_registration_date", from_path if start is None else to_path, quarantine=True)
        return
    if start is not None and end is not None and end < start:
        result.issue("reversed_registration_dates", to_path, quarantine=True)
        return
    result.add(
        "registrations", id=entity_id(result.record_id, "registration"), product_id=product, package_id=package,
        record_id=result.record_id, country=source.upper(), number=number,
        valid_from=start, valid_to=end, is_active=_active(raw.get("is_active")) if source == "kg" else None,
        holder_raw=label(raw.get("registration_holder")) if source == "ru" else None,
        source_status=label(raw.get("esklp_status")) if source == "ru" else None,
    )
    result.parsed["registration_fields"] = {
        "number": "registration_number", "valid_from": from_path,
        **(
            {"valid_to": to_path, "is_active": "is_active"} if source == "kg"
            else {
                "source_status": "esklp_status", "holder_raw": "registration_holder",
                "reported_jurisdiction": "registration_jurisdiction",
            }
        ),
    }


def _package(
    result: Projection, source: str, raw: dict, product: UUID, parent_id: UUID, parent: dict,
) -> UUID:
    package = entity_id(result.record_id, "package")
    dosage_field = "dosage" if source == "web" else "dosage_raw"
    dosage = label(raw.get(dosage_field))
    names = {"kg": "full_brand_name", "ru": "label_name", "web": "name"}
    presentations = {"kg": "package_type", "ru": "primary_package_description", "web": "packSize"}
    code_fields = {"kg": "gtin", "ru": "gtin_raw", "web": "barcode"}
    maker_country_field = {"kg": "country", "ru": "manufacturing_country_raw", "web": None}[source]
    presentation = label(raw.get(presentations[source]))
    quantity = _positive_qty(raw.get("quantity")) if source == "kg" else None
    field_map = {
        "version": VERSION,
        "package": {
            "record_id": str(result.record_id), "label": names[source], "dosage_text": dosage_field,
            "presentation": presentations[source], "gtin": code_fields[source],
        },
        "product": {
            "record_id": str(parent_id), "manufacturer": "manufacturer",
            "manufacturer_country": maker_country_field,
        },
    }
    if source == "kg":
        field_map["package"].update(secondary_quantity="quantity", volume="volume", is_active="is_active")
    if source == "ru":
        field_map["package"].update(
            dosage_normalized_by_source="dosage_normalized_by_source", primary_type="primary_package_type",
            primary_count="primary_package_count_raw", primary_size="primary_package_size_raw",
            primary_description="primary_package_description", package_level="gtin_package_level",
        )
    package_level = label(raw.get("gtin_package_level")) if source == "ru" else None
    result.add("packages", id=package, product_id=product, presentation=presentation, basis_record=result.record_id)
    result.add(
        "package_sources", package_id=package, record_id=result.record_id, field_map=field_map,
        label_raw=reported(raw.get(names[source])), dosage_text=reported(raw.get(dosage_field)),
        dosage_method=("label_parser" if source == "kg" else "source") if dosage else None,
        dosage_normalized_by_source=label(raw.get("dosage_normalized_by_source")) if source == "ru" else None,
        primary_type=label(raw.get("primary_package_type")) if source == "ru" else None,
        primary_count_text=label(raw.get("primary_package_count_raw")) if source == "ru" else None,
        primary_size_text=label(raw.get("primary_package_size_raw")) if source == "ru" else None,
        primary_description=presentation if source == "ru" else None,
        package_level=package_level if package_level in {"primary", "secondary", "group"} else None,
        secondary_type=presentation if source == "kg" else None,
        secondary_quantity=quantity, volume_text=label(raw.get("volume")) if source == "kg" else None,
        is_active=_active(raw.get("is_active")) if source == "kg" else None,
    )
    if source == "kg" and raw.get("quantity") is not None and quantity is None:
        result.issue("unusable_reported_quantity", "quantity")
    maker_label = label(parent.get("manufacturer"))
    if maker_label:
        maker_id = entity_id(parent_id, "reported-manufacturer")
        country = _COUNTRIES.get(comparison_text(parent.get(maker_country_field))) if maker_country_field else None
        result.add("manufacturers", id=maker_id, label=maker_label, country=country)
        result.add("package_makers", package_id=package, record_id=result.record_id, maker_id=maker_id, role="manufacturer")
    if dosage and (match := _DOSE.fullmatch(dosage)):
        result.parsed["dosage_observation"] = {
            "value": match[1].replace(",", "."), "unit_as_reported": match[2], "path": dosage_field,
        }
    if source == "web" and presentation and (match := _NUMBERED_WEB_PACK.fullmatch(presentation)):
        result.parsed["pack_observation"] = {"count": match[1], "unit_as_reported": match[2], "path": "packSize"}
    result.parsed["package_id"] = str(package)
    result.parsed["comparison"] = {
        "brand": comparison_text(raw.get(names[source]) or parent.get("brand_name")),
        "inn": comparison_text(parent.get("inn")),
        "dosage": comparison_text(dosage),
        "manufacturer": comparison_text(maker_label),
        "form": comparison_text(parent.get("form" if source == "web" else "drug_form")),
        "pack_presentation": comparison_text(presentation),
        "pack_quantity": comparison_text(raw.get("quantity") if source == "kg" else raw.get("primary_package_count_raw")),
        "pack_size": comparison_text(raw.get("volume") if source == "kg" else raw.get("primary_package_size_raw")),
    }
    path = code_fields[source]
    digits, gtin, reason = parse_gtin(raw.get(path))
    cached_key = label(raw.get("gtin_key" if source == "kg" else "gtin14")) if source != "web" else None
    if gtin and cached_key is not None and cached_key != gtin:
        reason, gtin = "source_gtin_key_mismatch", None
    result.parsed["gtin"] = {"digits": digits, "key": gtin, "path": path}
    if reason:
        result.issue(reason, path, quarantine=source != "web" or reason != "missing_gtin")
    elif source == "web":
        result.issue("unconfirmed_gtin_market", path, quarantine=True)
    else:
        result.add("gtin_cases", gtin=gtin)
        result.add("claims", id=entity_id(result.record_id, "claim"), gtin=gtin, market=source.upper(),
                   package_id=package, record_id=result.record_id, raw_code=raw[path], digits=digits)
    return package


def project(source: str, relation: str, row: dict) -> Projection:
    record_id, raw = row["id"], row["raw"]
    result = Projection(record_id)
    if relation == "documents":
        result.issue("document_kept_as_source_evidence", "document_type", quarantine=True)
    elif source == "kg" and relation == "medications":
        product = _product(result, source, raw, "drug_form", [
            ("brand_name_ru", "ru"), ("brand_name_kg", "ky"), ("brand_name_en", "en"), ("brand_name", None),
        ])
        if product:
            _registration(result, raw, source, product, None)
    elif source == "kg":
        parent_id = row["parent_id"]
        parent = row["parent_raw"]
        if parent_id is None or not isinstance(parent, dict) or not row["parent_product_id"]:
            result.issue("missing_kg_product", "medication_id", quarantine=True)
        else:
            _package(result, source, raw, entity_id(parent_id, "product"), parent_id, parent)
    else:
        form_field = "form" if source == "web" else "drug_form"
        names = [("name", None)] if source == "web" else [("brand_name", None), ("label_name", None)]
        product = _product(result, source, raw, form_field, names)
        if product:
            package = _package(result, source, raw, product, record_id, raw)
            if source == "ru":
                _registration(result, raw, source, product, package)
    return result
