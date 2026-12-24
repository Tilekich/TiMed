"""Reconcile an imported personal cabinet and authorize one managed browser to write."""

import json
import time
from decimal import Decimal
from typing import Annotated
from uuid import UUID

from cryptography.fernet import InvalidToken
from fastapi import APIRouter, Request, Response
from pydantic import StringConstraints, UUID4
from sqlalchemy import text

from timed.auth.routes import get_accounts, request_session_binding
from timed.inventory.models import Input
from timed.legacy_import import (
    NO_STORE, UNIT_CODES, Plan, digest, encode, fail, legacy_id, scoped, submit, target_cursor,
)

router = APIRouter(prefix="/v1/households/{household_id}/cabinets/{cabinet_id}/legacy-cutover", tags=["legacy cutover"])
BROWSER_HEADER = "X-Timed-Cutover-Browser"


class Review(Input):
    plan: Plan
    browser_id: UUID4


class Switch(Input):
    review: Annotated[str, StringConstraints(strict=True, min_length=1, max_length=2048)]


def record(session, household_id):
    return session.execute(text("""
        SELECT i.id, i.cabinet_id, i.plan_hash, i.receipt, c.browser_id
        FROM app.legacy_imports i LEFT JOIN app.legacy_cutovers c ON c.import_id=i.id
        WHERE i.household_id=:household AND i.owner_id=app.actor()
    """), {"household": household_id}).one_or_none()


def managed_origin(request):
    origin = request.app.state.legacy_cutover_origin
    return origin if origin and origin.startswith("https://") and origin == get_accounts(request).oidc.settings.web_origin else None


def browser_matches(request, row):
    return row.browser_id is not None and request.headers.getlist(BROWSER_HEADER) == [str(row.browser_id)]


def inventory_writer_allowed(request, session, household_id, cabinet_id):
    row = record(session, household_id)
    if row is None:
        return True
    origin = managed_origin(request)
    if origin is None and row.browser_id is None:
        return True  # Preserve stage 5.3 in deployments that have never enabled cutover.
    return bool(origin and row.cabinet_id == cabinet_id and request.headers.getlist("origin") == [origin]
                and browser_matches(request, row))


def require_origin(request):
    origin = managed_origin(request)
    if not origin or request.headers.getlist("origin") != [origin]:
        raise fail(409, "unmanaged_cutover_origin")
    return origin


def require_record(session, scope):
    row = record(session, scope["household"])
    if row is None or row.cabinet_id != scope["cabinet"]:
        raise fail(404, "import_not_found")
    return row


def reconcile(session, scope, imported, plan):
    issues = []
    later = []

    def issue(entity, index, field):
        issues.append({"entity": entity, "index": index, "field": field})

    def compare(entity, index, actual, expected):
        if actual is None:
            issue(entity, index, "missing")
            return
        for field, value in expected.items():
            if actual[field] != value:
                issue(entity, index, field)

    def stable(kind, value):
        return legacy_id(imported.id, kind, value)

    places = {row.id: row for row in session.execute(text("""
        SELECT id,name FROM app.places WHERE household_id=:household AND cabinet_id=:cabinet AND deleted_at IS NULL
    """), scope).mappings()}
    for index, place in enumerate(plan.places, 1):
        compare("places", index, places.pop(stable("place", place.id), None), {"name": place.name})
    if places:
        issue("places", None, "extra")

    batches = {row.id: row for row in session.execute(text("""
        SELECT b.id,b.item_id,b.place_id,b.display_name,b.unit,b.balance,b.local_barcode,b.expires_on,
            b.expiry_precision,b.expiry_origin,i.display_name AS item_name,i.unit AS item_unit,
            count(m.id) FILTER (WHERE m.kind='opening') AS opening_count,
            COALESCE(sum(m.delta) FILTER (WHERE m.kind='opening'),0) AS opening_qty,
            array_agg(m.command_id) FILTER (WHERE m.kind='opening') AS opening_commands,
            count(m.id) FILTER (WHERE m.kind<>'opening') AS later_count,
            COALESCE(sum(m.delta) FILTER (WHERE m.kind<>'opening'),0) AS later_delta
        FROM app.batches b JOIN app.items i ON (i.household_id,i.id)=(b.household_id,b.item_id)
        LEFT JOIN app.movements m ON (m.household_id,m.batch_id)=(b.household_id,b.id)
        WHERE b.household_id=:household AND b.cabinet_id=:cabinet AND b.deleted_at IS NULL AND i.deleted_at IS NULL
        GROUP BY b.id,i.id
    """), scope).mappings()}
    for index, batch in enumerate(plan.batches, 1):
        actual = batches.pop(stable("batch", batch.id), None)
        quantity = Decimal(batch.qty)
        unit = UNIT_CODES[batch.unit]
        compare("batches", index, actual, {
            "item_id": stable("item", batch.id), "place_id": stable("place", batch.place_id),
            "display_name": batch.name, "unit": unit, "item_name": batch.name, "item_unit": unit,
            "local_barcode": batch.barcode, "expires_on": batch.expiry.as_date() if batch.expiry else None,
            "expiry_precision": batch.expiry.precision if batch.expiry else None,
            "expiry_origin": "legacy" if batch.expiry else None,
            "opening_count": int(quantity > 0), "opening_qty": quantity,
            "opening_commands": [stable("batch-command", batch.id)] if quantity else None,
        })
        if actual:
            compare("batches", index, actual, {"balance": quantity + actual.later_delta})
            if actual.later_count:
                later.append({"index": index, "count": actual.later_count,
                              "opening": format(quantity, "f"), "delta": format(actual.later_delta, "f"),
                              "balance": format(actual.balance, "f")})
    if batches:
        issue("batches", None, "extra")
    item_count = session.scalar(text("""
        SELECT count(*) FROM app.items WHERE household_id=:household AND deleted_at IS NULL
    """), scope)
    if item_count != len(plan.batches):
        issue("items", None, "count")
    return issues, later


def make_review(request, household_id, cabinet_id, data, identity):
    origin = require_origin(request)
    with scoped(request, household_id, cabinet_id, write=True, identity=identity) as (session, scope):
        imported = require_record(session, scope)
        if imported.browser_id is not None:
            raise fail(409, "cutover_already_active")
        if imported.plan_hash != digest(data.plan):
            raise fail(409, "cutover_plan_changed")
        issues, later = reconcile(session, scope, imported, data.plan)
        receipt = imported.receipt["summary"]
        available = session.scalar(text("""
            SELECT EXISTS (SELECT FROM app.legacy_history WHERE import_id=:id)
        """), {"id": imported.id})
        result = {"issues": issues, "later": later, "summary": receipt, "history_available": available,
                  "import_id": str(imported.id), "review": None}
        if not issues:
            stamp = {"purpose": "legacy-cutover-v1", "origin": origin, "account": str(scope["owner"]),
                     "household": str(household_id), "cabinet": str(cabinet_id), "import": str(imported.id),
                     "digest": imported.plan_hash, "cursor": target_cursor(session, scope),
                     "session": request_session_binding(request, identity),
                     "browser": str(data.browser_id), "until": int(time.time()) + 300}
            result["review"] = get_accounts(request).cipher.encrypt(encode(stamp).encode()).decode()
        return result


def activate(request, household_id, cabinet_id, data, identity):
    origin = require_origin(request)
    try:
        stamp = json.loads(get_accounts(request).cipher.decrypt(data.review.encode()))
        browser_id = UUID(stamp["browser"])
        if browser_id.version != 4:
            raise ValueError("Invalid browser identifier")
    except (InvalidToken, ValueError, TypeError, KeyError, AttributeError):
        raise fail(409, "cutover_review_invalid") from None
    with scoped(request, household_id, cabinet_id, write=True, identity=identity) as (session, scope):
        imported = require_record(session, scope)
        expected = {"purpose": "legacy-cutover-v1", "origin": origin, "account": str(scope["owner"]),
                    "household": str(household_id), "cabinet": str(cabinet_id), "import": str(imported.id),
                    "digest": imported.plan_hash}
        if any(stamp.get(key) != value for key, value in expected.items()):
            raise fail(409, "cutover_review_changed")
        if imported.browser_id:
            if imported.browser_id != browser_id:
                raise fail(409, "cutover_already_active")
        else:
            if (stamp.get("session") != request_session_binding(request, identity) or stamp["until"] <= time.time()
                    or stamp["cursor"] != target_cursor(session, scope)):
                raise fail(409, "cutover_review_changed")
            if session.scalar(text("""
                SELECT EXISTS (SELECT FROM sync.commands WHERE household_id=:household AND status='pending')
            """), scope):
                raise fail(409, "cutover_pending_command")
            session.execute(text("""
                INSERT INTO app.legacy_cutovers(import_id,owner_id,household_id,browser_id)
                VALUES (:id,:owner,:household,:browser)
            """), {**scope, "id": imported.id, "browser": browser_id})
        return {"state": "active", "import_id": str(imported.id)}


@router.get("")
def state(request: Request, response: Response, household_id: UUID, cabinet_id: UUID):
    with scoped(request, household_id, cabinet_id) as (session, scope):
        imported = record(session, household_id)
        origin = managed_origin(request)
        response.headers.update(NO_STORE)
        if imported is None or (not origin and imported.browser_id is None):
            return {"state": "regular"}
        if imported.browser_id is None:
            return {"state": "required" if imported.cabinet_id == cabinet_id else "read_only",
                    "origin": origin, "import_id": str(imported.id)}
        state = "active" if origin and imported.cabinet_id == cabinet_id and browser_matches(request, imported) else "read_only"
        return {"state": state, "import_id": str(imported.id), "origin": origin,
                "cabinet_id": str(imported.cabinet_id)}


@router.post("/review")
async def review(request: Request, response: Response, household_id: UUID, cabinet_id: UUID):
    return await submit(request, response, household_id, cabinet_id, Review, make_review, require_import=False)


@router.post("")
async def switch(request: Request, response: Response, household_id: UUID, cabinet_id: UUID):
    return await submit(request, response, household_id, cabinet_id, Switch, activate, require_import=False)
