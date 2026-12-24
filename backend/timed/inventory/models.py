from calendar import monthrange
from datetime import UTC, date
from decimal import Decimal
from typing import Annotated, Generic, Literal, TypeVar
from uuid import UUID

from pydantic import (
    AfterValidator, AwareDatetime, BaseModel, BeforeValidator, ConfigDict, Field, StringConstraints, model_validator,
)


def printable(value: str) -> str:
    if not value.isprintable():
        raise ValueError("Use printable text")
    return value


Label = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200),
                  AfterValidator(printable)]
UnitCode = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=50),
                     AfterValidator(printable)]
Version = Annotated[int, Field(strict=True, ge=1, le=2**63 - 1)]


def canonical_quantity(value: str) -> str:
    return value.rstrip("0").rstrip(".") if "." in value else value


def positive(value: str) -> str:
    if Decimal(value) <= 0:
        raise ValueError("Quantity must be positive")
    return value


def iso_date(value: object) -> date:
    if not isinstance(value, str):
        raise ValueError("Use an ISO calendar date")
    parsed = date.fromisoformat(value)
    if parsed.isoformat() != value:
        raise ValueError("Use an ISO calendar date")
    return parsed


Quantity = Annotated[str, StringConstraints(strict=True, pattern=r"^(0|[1-9][0-9]{0,14})(\.[0-9]{1,6})?$"),
                     AfterValidator(canonical_quantity)]
UTCInstant = Annotated[AwareDatetime, AfterValidator(lambda value: value.astimezone(UTC))]


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")


class DayExpiry(Input):
    precision: Literal["day"]
    value: Annotated[str, StringConstraints(strict=True, pattern=r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$")]

    @model_validator(mode="after")
    def validate_date(self):
        self.as_date()
        return self

    def as_date(self) -> date:
        return date.fromisoformat(self.value)


class MonthExpiry(Input):
    precision: Literal["month"]
    value: Annotated[str, StringConstraints(strict=True, pattern=r"^[0-9]{4}-[0-9]{2}$")]

    @model_validator(mode="after")
    def validate_date(self):
        self.as_date()
        return self

    def as_date(self) -> date:
        first = date.fromisoformat(self.value + "-01")
        return first.replace(day=monthrange(first.year, first.month)[1])


Expiry = Annotated[DayExpiry | MonthExpiry, Field(discriminator="precision")]


class CatalogSelection(Input):
    package_id: UUID
    market: Annotated[str, StringConstraints(strict=True, pattern=r"^[A-Z]{2}$")]


class BatchInput(Input):
    place_id: UUID
    expiry: Expiry | None = None
    lot: Label | None = None
    local_barcode: Label | None = None
    acquired_on: Annotated[date, BeforeValidator(iso_date)] | None = None
    catalog: CatalogSelection | None = None
    opening_quantity: Quantity = "0"


class CommandBase(Input):
    command_id: UUID
    entity_id: UUID
    protocol_version: Literal[1] = 1
    cabinet_id: UUID


class CreatePlace(CommandBase):
    kind: Literal["place.create"]
    name: Label


class RenamePlace(CommandBase):
    kind: Literal["place.rename"]
    base_version: Version
    name: Label


class DeletePlace(CommandBase):
    kind: Literal["place.delete"]
    base_version: Version


class CreateItem(CommandBase):
    kind: Literal["item.create"]
    display_name: Label
    unit: UnitCode
    batch_id: UUID
    batch: BatchInput


class AddBatch(CommandBase):
    kind: Literal["batch.add"]
    item_id: UUID
    batch: BatchInput


class UpdateBatch(CommandBase):
    kind: Literal["batch.update"]
    base_version: Version
    place_id: UUID | None = None
    expiry: Expiry | None = None

    @model_validator(mode="after")
    def validate_update(self):
        if self.place_id is None and ("place_id" in self.model_fields_set or "expiry" not in self.model_fields_set):
            raise ValueError("Provide a place_id, an expiry update, or both")
        return self


class ChangeStock(CommandBase):
    kind: Literal["stock.credit", "stock.debit"]
    base_version: Version
    quantity: Annotated[Quantity, AfterValidator(positive)]


InventoryCommand = Annotated[
    CreatePlace | RenamePlace | DeletePlace | CreateItem | AddBatch | UpdateBatch | ChangeStock,
    Field(discriminator="kind"),
]


class CommandResult(BaseModel):
    command_id: UUID
    entity_id: UUID
    status: Literal["applied", "conflict", "rejected"]
    reason: str | None = None
    server_version: int | None = None


class InventoryError(BaseModel):
    detail: str


class InvalidCommandField(BaseModel):
    loc: list[str | int]
    msg: str
    type: str


class InvalidCommandRequest(BaseModel):
    detail: list[InvalidCommandField]


class Cabinet(BaseModel):
    id: UUID
    name: str


class Place(Cabinet):
    version: int


class Unit(BaseModel):
    code: str
    dimension: str
    display_name: str


class Item(BaseModel):
    id: UUID
    display_name: str
    unit: str
    balance: Decimal


class Batch(Item):
    item_id: UUID
    place_id: UUID
    package_id: UUID | None
    local_barcode: str | None
    lot: str | None
    acquired_on: date | None
    expires_on: date | None
    expiry_precision: Literal["day", "month"] | None
    expiry_origin: Literal["manual", "confirmed_scan", "legacy"] | None
    version: int


class Movement(BaseModel):
    id: UUID
    kind: Literal["opening", "purchase", "take", "adjust", "reversal"]
    delta: Decimal
    occurred_at: UTCInstant


Entry = TypeVar("Entry")


class Page(BaseModel, Generic[Entry]):
    items: list[Entry]
    next_after: UUID | None = None


class MovementPage(BaseModel):
    items: list[Movement]
    next_before_at: UTCInstant | None = None
    next_before_id: UUID | None = None
