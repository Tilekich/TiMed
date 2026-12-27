from calendar import monthrange
from datetime import UTC, date, datetime
from decimal import Decimal
from itertools import pairwise
from typing import Annotated, ClassVar, Generic, Literal, TypeVar
from uuid import UUID

from pydantic import (
    AfterValidator, AwareDatetime, BaseModel, BeforeValidator, ConfigDict, Field, StringConstraints, model_serializer,
    model_validator,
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


def utc_instant(value: datetime) -> datetime:
    try:
        return value.astimezone(UTC)
    except OverflowError:
        raise ValueError("Timestamp outside the UTC calendar") from None


Quantity = Annotated[str, StringConstraints(strict=True, pattern=r"^(0|[1-9][0-9]{0,14})(\.[0-9]{1,6})?$"),
                     AfterValidator(canonical_quantity)]
UTCInstant = Annotated[AwareDatetime, AfterValidator(utc_instant)]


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


CalendarDate = Annotated[date, BeforeValidator(iso_date)]
# How many decreases made by hand one command can explain.
MAX_ANSWERS = 1000
ClockTime = Annotated[str, StringConstraints(strict=True, pattern=r"^([01][0-9]|2[0-3]):[0-5][0-9]$")]
ZoneName = Annotated[str, StringConstraints(strict=True, pattern=r"^[A-Za-z][A-Za-z0-9_+/-]{0,63}$")]
Dose = Annotated[Quantity, AfterValidator(positive)]
ReminderLead = Annotated[int, Field(strict=True, ge=0, le=1440)]
Visibility = Literal["private", "family"]


class ScheduleCommand(CommandBase):
    """Commands that need TIMED_SCHEDULE_MODE=on."""


# States that a dose starting today is meant in addition to one already taken today.
AdditionalDose = Annotated[bool, Field(strict=True)]


class LaterFields(Input):
    """Fields added after commands were already sent: unset ones must not change the hash of a repeated request."""
    later: ClassVar[tuple[str, ...]] = ()

    @model_serializer(mode="wrap")
    def omit_unset(self, serialize):
        data = serialize(self)
        for name in self.later:
            if getattr(self, name) == type(self).model_fields[name].default:
                data.pop(name, None)
        return data


class NewSlot(LaterFields):
    later = ("starts_on", "ends_on")
    id: UUID
    local_time: ClockTime
    remind_before_min: ReminderLead | None = None
    # Its own days inside the plan, so that changing a dose keeps "from tomorrow" and "until Friday".
    starts_on: CalendarDate | None = None
    ends_on: CalendarDate | None = None


class ReplacedPlan(Input):
    plan_id: UUID
    base_version: Version


class CreatePlan(ScheduleCommand):
    kind: Literal["plan.create"]
    item_id: UUID
    dose: Dose
    starts_on: CalendarDate
    ends_on: CalendarDate | None = None
    zone: ZoneName
    visibility: Visibility = "private"
    slots: list[NewSlot] = Field(min_length=1, max_length=50)
    replaces: ReplacedPlan | None = None
    additional_dose: AdditionalDose = False

    @model_validator(mode="after")
    def validate_plan(self):
        if self.ends_on is not None and self.ends_on < self.starts_on:
            raise ValueError("The last day precedes the first")
        for slot in self.slots:
            first, last = slot.starts_on or self.starts_on, slot.ends_on or self.ends_on
            if first < self.starts_on or (last is not None and (last < first or (self.ends_on or last) < last)):
                raise ValueError("A time lies outside its plan")
        if len({slot.id for slot in self.slots}) != len(self.slots):
            raise ValueError("Repeated time")
        # The same time may pause and come back, but never be due twice on one day.
        days = sorted((slot.local_time, slot.starts_on or self.starts_on, slot.ends_on or self.ends_on or date.max)
                      for slot in self.slots)
        if any(earlier[0] == later[0] and later[1] <= earlier[2] for earlier, later in pairwise(days)):
            raise ValueError("Repeated time")
        return self


class EndPlan(ScheduleCommand):
    kind: Literal["plan.end"]
    base_version: Version
    last_day: CalendarDate


class SharePlan(ScheduleCommand):
    kind: Literal["plan.share"]
    base_version: Version
    visibility: Visibility


class AddSlot(ScheduleCommand, LaterFields):
    later = ("plan_version",)
    kind: Literal["slot.add"]
    plan_id: UUID
    # The plan as it was shown: its other times are what the user has judged the new one by.
    plan_version: Version | None = None
    local_time: ClockTime
    starts_on: CalendarDate
    remind_before_min: ReminderLead | None = None
    additional_dose: AdditionalDose = False


class EndSlot(ScheduleCommand, LaterFields):
    later = ("plan_version",)
    kind: Literal["slot.end"]
    base_version: Version
    plan_version: Version | None = None
    last_day: CalendarDate


class RemindSlot(ScheduleCommand):
    kind: Literal["slot.remind"]
    base_version: Version
    remind_before_min: ReminderLead | None


class MarkIntake(ScheduleCommand):
    slot_id: UUID
    local_day: CalendarDate
    # Zero states that the client has seen no mark for this dose yet.
    base_version: Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]


class ManualDebit(Input):
    """What the user said about a decrease made by hand: this very dose, or something else."""
    id: UUID
    answer: Literal["same", "separate"]


class TakeIntake(MarkIntake, LaterFields):
    later = ("manual_debits", "confirm_partial", "confirmed_expiry")
    kind: Literal["intake.take"]
    batch_id: UUID
    taken_at: UTCInstant | None = None
    confirm_expired: Annotated[bool, Field(strict=True)] = False
    # The expiry that was on the screen: a date corrected since then needs a new confirmation.
    confirmed_expiry: CalendarDate | None = None
    # Missing means that the client has shown none.
    manual_debits: list[ManualDebit] | None = Field(default=None, max_length=MAX_ANSWERS)
    # The user has seen that the decreases answered as "same" do not add up to exactly one dose.
    confirm_partial: Annotated[bool, Field(strict=True)] = False

    @model_validator(mode="after")
    def distinct_debits(self):
        if len({row.id for row in self.manual_debits or []}) != len(self.manual_debits or []):
            raise ValueError("Repeated decrease")
        return self


class MissIntake(MarkIntake):
    kind: Literal["intake.miss"]


class UndoIntake(ScheduleCommand, LaterFields):
    later = ("medicine_returned",)
    kind: Literal["intake.undo"]
    base_version: Version
    # Matters only for a dose that replaced a decrease made by hand. By default that decrease comes back.
    medicine_returned: Annotated[bool, Field(strict=True)] = False


InventoryCommand = Annotated[
    CreatePlace | RenamePlace | DeletePlace | CreateItem | AddBatch | UpdateBatch | ChangeStock
    | CreatePlan | EndPlan | SharePlan | AddSlot | EndSlot | RemindSlot | TakeIntake | MissIntake | UndoIntake,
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
