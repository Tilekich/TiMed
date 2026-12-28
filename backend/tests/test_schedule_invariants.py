"""What must hold for the schedule after any sequence of commands.

Two devices act on pages of different age, repeat commands and change the plan while the clock runs on. Their user is
honest and keeps count of the medicine in the box, so the stock has to match the box after every step:

1. the balance of a batch is the sum of its entries, never negative, and equals what is in the box;
2. a dose is debited exactly once if and only if it is marked as taken;
3. a dose is never debited while a decrease made by hand is unexplained;
4. a refused command changes nothing at all;
5. a repeated command gives its first answer and changes nothing;
6. marks change only by a mark or its withdrawal, the times of a plan only by a command about the plan;
7. a time never asks twice on one day, and one version of a plan is replaced at most once;
8. after today's dose no new time asks for a dose today unless the user has said so;
9. a command is applied only to the version of the dose, the time and the plan that its author has seen;
10. a new plan whose author names no days for a time never gives this time days that it did not have.
"""

import os
import unicodedata
from datetime import timedelta
from decimal import Decimal
from random import Random
from uuid import uuid4
from zoneinfo import ZoneInfo

import pytest
from sqlalchemy import text

from test_inventory_api import inventory
from test_schedule import MIDDAY, ZONE, day, plans
from test_schedule_corrections import named_stock
from test_schedule_stabilization import answers, hand
from timed.inventory import schedule

TABLES = ("batches", "movements", "plans", "slots", "occurrences", "intake_events", "prior_intakes", "places", "items")
SCHEDULE_REFUSALS = {
    "stale_version", "manual_debits_changed", "dose_marked_today", "time_in_use", "plan_has_marks", "not_found",
    "day_outside_plan", "insufficient_stock", "invalid_transition", "slot_days_changed", "future_day",
}


class Household:
    #           debit take miss undo replace add end_time end_plan new tick
    WEIGHTS = {"doses": [4, 8, 1, 4, 5, 5, 3, 1, 2, 4], "plans": [0, 3, 0, 1, 12, 8, 6, 2, 2, 3]}

    def __init__(self, hand, monkeypatch, focus, seed):
        self.hand, self.plans, self.api, self.random = hand, hand.plans, hand.api, Random(seed)
        self.weights = self.WEIGHTS[focus]
        self.clock, self.monkeypatch = MIDDAY - timedelta(hours=10), monkeypatch
        self.tick(0)
        place = self.api.apply("place.create", name="Synthetic shelf")
        self.item, first = named_stock(self.api, place, "Ёлочный сироп", "40")
        expired = {"precision": "day", "value": day(-30)}
        second = self.api.apply("batch.add", item_id=self.item, batch={"place_id": place, "expiry": expired, "opening_quantity": "40"})
        self.namesake, third = named_stock(self.api, place, unicodedata.normalize("NFD", "ЁЛОЧНЫЙ СИРОП"), "40")
        self.batches = [first, second]
        self.box = {first: Decimal(40), second: Decimal(40), third: Decimal(40)}
        self.meaning = {}  # The moment of a decrease -> the dose it was made for, or None.
        self.sent, self.replaced, self.log = [], set(), []
        self.outcomes = {}
        self.plans.plan(self.item, "08:00", "20:00", starts_on=day(-2))
        self.pages = [self.read(), self.read()]

    def tick(self, hours):
        self.clock += timedelta(hours=hours, seconds=1)
        self.monkeypatch.setattr(schedule, "now", lambda: self.clock)

    # What the database holds, and what a page has read

    def rows(self):
        with self.api.owner.connect() as db:
            return db.execute(text(" UNION ALL ".join(
                f"SELECT '{table}', count(*), md5(string_agg(x::text, '|' ORDER BY x::text)) FROM app.{table} x"
                for table in TABLES))).all()

    def versions(self):
        with self.api.owner.connect() as db:
            self.known = [{"id": row.id, "times": row.times} for row in db.execute(text(
                "SELECT plan_id::text AS id, array_agg(id::text) AS times FROM app.slots GROUP BY 1"))]
            return dict(db.execute(text("""
                SELECT id::text, version FROM app.occurrences UNION ALL SELECT id::text, version FROM app.slots
                UNION ALL SELECT id::text, version FROM app.plans""")).all())

    def calendar(self):
        today = self.clock.astimezone(ZoneInfo(ZONE)).date()
        return self.plans.intakes((today - timedelta(days=12)).isoformat(), (today + timedelta(days=8)).isoformat())

    def read(self):
        doses = [row for row in self.calendar() if row["editable"]]
        return {"plans": self.plans.plans(), "doses": doses, "debits": {}}

    def debits(self, page, dose):
        """The page keeps the first list it has seen until it is refreshed, like an open form."""
        if dose["id"] not in page["debits"]:
            page["debits"][dose["id"]] = self.hand.listed(dose["slot_id"], dose["local_day"]).json().get("items")
        return page["debits"][dose["id"]]

    # Commands

    def send(self, body, extra=False):
        before, calendar, versions = self.rows(), self.calendar(), self.versions()
        answer = self.api.send(body)
        result = answer.json()
        assert answer.status_code in (200, 404, 409, 422) and "status" in result, (body, result)
        self.outcomes.setdefault(body["kind"], {}).setdefault(result["reason"], 0)
        self.outcomes[body["kind"]][result["reason"]] += 1
        self.log.append((body["kind"], result["reason"]))
        applied = result["status"] == "applied"
        after = self.rows()
        if applied:
            seen = {body["entity_id"]: body["base_version"]} if "base_version" in body else {}
            if body.get("replaces"):
                seen[body["replaces"]["plan_id"]] = body["replaces"]["base_version"]
            if "plan_version" in body:
                plan = body.get("plan_id") or next(row["id"] for row in self.known if body["entity_id"] in row["times"])
                seen[plan] = body["plan_version"]
            assert seen == {key: versions.get(key, 0) for key in seen}, ("9", body)
        else:
            assert result["reason"] in SCHEDULE_REFUSALS, (body, result)
            assert after == before, ("4: a refusal changed something", body, result)
        self.sent.append((body, result))
        # 5: any earlier command, not only the last one, may arrive again.
        old_body, old_result = self.random.choice([self.sent[-1], self.random.choice(self.sent)])
        assert self.api.send(old_body).json() == old_result
        assert self.rows() == after, ("5: a repeat changed something", old_body)
        self.check(body, calendar, applied, extra)
        return applied

    def check(self, body, before, applied, extra):
        with self.api.owner.connect() as db:
            for batch, balance, total in db.execute(text("""
                SELECT b.id::text, b.balance, (SELECT coalesce(sum(delta), 0) FROM app.movements m WHERE m.batch_id = b.id)
                FROM app.batches b""")):
                assert balance == total >= 0, "1"
            wrong = db.execute(text("""
                SELECT o.id, o.state, count(m.id), sum(m.delta) FROM app.occurrences o
                JOIN app.slots s ON s.id = o.slot_id JOIN app.plans p ON p.id = s.plan_id
                LEFT JOIN app.movements m ON m.occurrence_id = o.id AND m.kind = 'take'
                  AND NOT EXISTS (SELECT FROM app.movements r WHERE r.reverses = m.id)
                GROUP BY o.id, o.state, p.dose
                HAVING count(m.id) <> CASE o.state WHEN 'taken' THEN 1 ELSE 0 END OR coalesce(-sum(m.delta), p.dose) <> p.dose
            """)).all()
            assert wrong == [], ("2", wrong)
        now = self.calendar()

        def marks(rows):
            return {(row["id"], row["state"], row["version"]) for row in rows if row["version"]}

        def due(rows):
            return sorted((row["local_day"], row["local_time"], row["quantity"], row["slot_id"]) for row in rows if row["in_plan"])

        if not body["kind"].startswith("intake."):
            assert marks(now) == marks(before), ("6: marks", body)
        if body["kind"].split(".")[0] not in ("plan", "slot"):
            assert due(now) == due(before), ("6: times", body)
        times = [(row["item_id"], row["local_day"], row["local_time"]) for row in now if row["in_plan"]]
        assert len(times) == len(set(times)), ("7", body)
        if applied and body.get("replaces"):
            key = tuple(body["replaces"].values())
            assert key not in self.replaced, "7: one version was replaced twice"
            self.replaced.add(key)
        if applied and body["kind"] in ("plan.create", "slot.add") and not extra:
            zone = body.get("zone") or next(row["zone"] for row in self.plans.plans() if row["id"] == body["plan_id"])
            today = self.clock.astimezone(ZoneInfo(zone)).date().isoformat()
            if any(row["state"] == "taken" and row["local_day"] == today for row in before):
                # The moment counts, not the reading of the clock: another zone makes another dose of the same hour.
                old = {(row["item_id"], row["due_at"]) for row in before if row["in_plan"]}
                assert {(row["item_id"], row["due_at"]) for row in now if row["in_plan"] and row["local_day"] == today} <= old, ("8", body)
        if applied and body.get("replaces"):
            had = {}
            for row in before:
                if row["plan_id"] == body["replaces"]["plan_id"] and row["in_plan"]:
                    had.setdefault(row["local_time"], set()).add(row["local_day"])
            silent = {slot["local_time"] for slot in body["slots"] if "starts_on" not in slot} & set(had)
            for row in now:
                if row["plan_id"] == body["entity_id"] and row["in_plan"] and row["local_time"] in silent:
                    assert row["local_day"] in had[row["local_time"]], ("10", body, row)

    def in_step(self):
        for batch, expected in self.box.items():
            assert self.hand.balance(batch) == expected, ("1: the box holds another amount", self.log[-3:])

    # What the user does

    def debit(self, page):
        doses = [row for row in page["doses"] if row["state"] != "taken" and row["due_at"] <= f"{self.clock:%Y-%m-%dT%H:%M:%SZ}"]
        dose = self.random.choice(doses) if doses and self.random.random() < .7 else None
        batch = self.random.choice(list(self.box))
        quantity = self.random.choice([Decimal(dose["quantity"]), Decimal(dose["quantity"]) / 2]) if dose else Decimal(1)
        if self.box[batch] < quantity:
            return
        self.tick(0)
        self.hand.debit(batch, format(quantity.normalize(), "f"), at=self.clock)
        self.box[batch] -= quantity
        self.meaning[self.clock.isoformat(timespec="seconds")] = dose and dose["id"]

    def purpose(self, row):
        moment = schedule.datetime.fromisoformat(row["occurred_at"]).isoformat(timespec="seconds")
        return self.meaning[moment]

    def begun(self, doses):
        """Mostly doses that can be marked already; a future one now and then has to be refused."""
        today = (self.clock + timedelta(hours=6)).date().isoformat()
        return doses if self.random.random() < .1 else [row for row in doses if row["local_day"] <= today]

    def take(self, page):
        doses = self.begun([row for row in page["doses"] if row["state"] in ("unmarked", "missed")])
        if not doses:
            return
        dose = self.random.choice(doses)
        shown = self.debits(page, dose)
        if shown is None:  # The time or the plan is gone: without the list a page sends nothing.
            return
        mine = [row for row in shown if self.purpose(row) == dose["id"]]
        # A dose from two batches or from another item cannot be linked, so the advice is not to mark it.
        if any(not row["countable"] for row in mine) or len({row["batch_id"] for row in mine}) > 1:
            return
        batch = mine[0]["batch_id"] if mine else self.random.choice(self.batches)
        reply = answers([row["id"] for row in mine], [row["id"] for row in shown if row not in mine], partial=True)
        if not shown and self.random.random() < .5:
            reply = {}
        expired = batch == self.batches[1]
        body = self.plans.take(dose["slot_id"], dose["local_day"], batch, dose["version"], **reply,
                               **({"confirm_expired": True, "confirmed_expiry": day(-30)} if expired else {}))
        if self.random.random() < .3:  # The other device is faster, perhaps with the very same dose.
            self.debit({**page, "doses": [dose]})
        if self.random.random() < .2:
            self.change_of_mind(dose)
        open_now = {row["id"] for row in self.hand.listed(dose["slot_id"], dose["local_day"]).json().get("items", [])}
        if self.send(body):
            assert open_now <= {row["id"] for row in shown}, "3: a decrease was left without an answer"
            # What was decreased beyond the dose has left the box as well, so counting it changes nothing.
            self.box[batch] -= max(Decimal(0), Decimal(dose["quantity"]) - sum(Decimal(row["quantity"]) for row in mine))

    def change_of_mind(self, dose):
        """The other device marks the dose and withdraws the mark: it looks untouched, but is not what the page has seen."""
        now = next((row for row in self.read()["doses"] if row["id"] == dose["id"]), None)
        if now and now["state"] == "unmarked" and self.send(self.plans.mark("intake.miss", now["slot_id"], now["local_day"], now["version"])):
            self.send(self.plans.undo(now["slot_id"], now["local_day"], now["version"] + 1))

    def miss(self, page):
        doses = self.begun([row for row in page["doses"] if row["state"] == "unmarked"])
        if doses:
            dose = self.random.choice(doses)
            self.send(self.plans.mark("intake.miss", dose["slot_id"], dose["local_day"], dose["version"]))

    def undo(self, page):
        doses = [row for row in page["doses"] if row["state"] in ("taken", "missed")]
        if not doses:
            return
        dose, returned = self.random.choice(doses), self.random.random() < .5
        body = {**self.plans.undo(dose["slot_id"], dose["local_day"], dose["version"]), "medicine_returned": returned}
        if self.send(body) and dose["state"] == "taken":
            counted = Decimal(0) if returned else Decimal(dose["replaced_debit"] or 0)
            self.box[dose["batch_id"]] += Decimal(dose["quantity"]) - counted

    def plan_of(self, page):
        return self.random.choice(page["plans"]) if page["plans"] else None

    def clock_time(self):
        return self.random.choice(["08:00", "09:30", "12:00", "20:00", "22:15"])

    def last_day(self, plan, slot=None):
        yesterday = (schedule.date.fromisoformat(plan["today"]) - timedelta(days=1)).isoformat()
        return max(filter(None, [yesterday, (slot or plan)["earliest_end"]]))

    def replace(self, page):
        plan = self.plan_of(page)
        if plan is None:
            return
        start = max((schedule.date.fromisoformat(self.last_day(plan)) + timedelta(days=1)).isoformat(), plan["starts_on"])
        knows_days, extra = self.random.random() < .6, self.random.random() < .3
        slots = [{"id": str(uuid4()), "local_time": row["local_time"],
                  **({"starts_on": max(start, row["added_on"])} if knows_days and row["added_on"] else {}),
                  **({"ends_on": row["ends_on"]} if knows_days and row["ends_on"] and row["ends_on"] != plan["ends_on"] else {})}
                 for row in plan["slots"] if not row["ends_on"] or row["ends_on"] >= start]
        if self.random.random() < .3 and self.clock_time() not in {row["local_time"] for row in slots}:
            slots.append({"id": str(uuid4()), "local_time": self.clock_time(), "starts_on": start})
        if not slots or len({row["local_time"] for row in slots}) < len(slots):
            return
        zone = self.random.choice([plan["zone"], plan["zone"], ZONE, "Europe/Berlin"])
        body = self.api.payload("plan.create", item_id=plan["item_id"], dose=self.random.choice(["1", "2"]), starts_on=start,
                                ends_on=plan["ends_on"], zone=zone, slots=slots, additional_dose=extra,
                                replaces={"plan_id": plan["id"], "base_version": plan["version"]})
        if plan["ends_on"] and plan["ends_on"] < start:
            body["ends_on"] = None
        self.send(body, extra)

    def add_time(self, page):
        plan, extra = self.plan_of(page), self.random.random() < .3
        if plan:
            start = (schedule.date.fromisoformat(plan["today"]) + timedelta(days=self.random.choice([0, 0, 0, 1, 2]))).isoformat()
            self.send(self.api.payload("slot.add", plan_id=plan["id"], local_time=self.clock_time(), starts_on=start,
                                       additional_dose=extra, plan_version=plan["version"]), extra)

    def end_time(self, page):
        plan = self.plan_of(page)
        if plan and len(plan["slots"]) > 1:
            slot = self.random.choice(plan["slots"])
            self.send(self.api.payload("slot.end", slot["id"], base_version=slot["version"], plan_version=plan["version"],
                                       last_day=self.last_day(plan, slot)))

    def end_plan(self, page):
        plan = self.plan_of(page)
        if plan and self.random.random() < .4:
            last = max(self.last_day(plan), (schedule.date.fromisoformat(plan["today"]) + timedelta(days=self.random.randint(-1, 3))).isoformat())
            self.send(self.api.payload("plan.end", plan["id"], base_version=plan["version"], last_day=last))

    def new_plan(self, page):
        if len(page["plans"]) < 2:
            extra, today = self.random.random() < .3, self.clock.astimezone(ZoneInfo(ZONE)).date().isoformat()
            self.send(self.api.payload("plan.create", item_id=self.item, dose="1", starts_on=today, zone=ZONE, additional_dose=extra,
                                       slots=[{"id": str(uuid4()), "local_time": self.clock_time()}]), extra)

    def step(self):
        index = self.random.randrange(2)
        if self.random.random() < .6:
            self.pages[index] = self.read()
        act = self.random.choices(
            [self.debit, self.take, self.miss, self.undo, self.replace, self.add_time, self.end_time, self.end_plan, self.new_plan,
             lambda _page: self.tick(self.random.choice([1, 5, 9, 13]))],
            self.weights)[0]
        act(self.pages[index])
        self.in_step()


# Every walk takes a while, so the ordinary run makes a few and a release check many: TIMED_WALKS=40.
@pytest.mark.parametrize("seed", range(int(os.environ.get("TIMED_WALKS", "2"))))
@pytest.mark.parametrize("focus", ["doses", "plans"])
def test_every_sequence_of_commands_keeps_the_schedule_and_the_stock_true(hand, monkeypatch, focus, seed):
    household = Household(hand, monkeypatch, focus, seed)
    for _ in range(60):
        household.step()
    hand.verify()
    print(household.outcomes)
    # Which of them are applied is a matter of chance: one walk may meet nothing but a faster second device.
    needed = {"doses": {"intake.take", "intake.undo"}, "plans": {"plan.create", "slot.add"}}[focus]
    assert needed <= set(household.outcomes), "the walk has to reach the commands"
    assert sum(reasons.get(None, 0) for reasons in household.outcomes.values()) >= 8, "most of the walk was refused"
