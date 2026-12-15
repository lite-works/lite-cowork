"""Independent expectations for the local report review.

This module is the oracle: it re-implements the documented review rules in
plain Python so the expectations never come from the application output.
Nothing here imports, executes or reads the report engine.

Documented rules used (from the 35bcf7f baseline):
  * money is carried as signed integer cents;
  * a refund subtracts exactly once, whatever sign the source used;
  * identical figures sharing one identifier are counted once and reported;
  * figures sharing one identifier that disagree are all excluded and reported;
  * incompatible currencies are never summed, there is one total per currency;
  * every figure keeps an exact source reference;
  * an unreadable row becomes an issue, never a dropped or zeroed figure.
"""

from __future__ import annotations

from dataclasses import dataclass, field
import re
from typing import Sequence

MIDDLE_DOT = "\u00b7"

REFUND_PATTERN = re.compile(r"refund|reimburse|credit note|\u9000\u6b3e|\u9000\u8d27", re.IGNORECASE)
CHARGE_PATTERN = re.compile(r"charge|payment|paid|debit|\u6536\u8d39|\u4ed8\u6b3e|\u652f\u51fa", re.IGNORECASE)
_MONEY_NOISE = re.compile(r"[^0-9.,()\-]")

# Expectations the application owners still have to confirm. They are never
# asserted as a pass or a failure.
PENDING_EXPECTATIONS: tuple[dict[str, str], ...] = (
    {
        "rule": "Rows that carry the same identifier in two different files are counted once and reported as duplicate-identical.",
        "why": "The baseline only documents de-duplication inside one review; cross-file behaviour belongs to the input adapters.",
        "owner": "web/src/reports/inputs.ts owner (web/src/reports/inputs.ts, brief.ts lane)",
    },
    {
        "rule": "An unreadable file produces one issue for that file and does not stop the other files from being read.",
        "why": "The scan contract exposes a per file issue field, but the issue code and wording are still being chosen.",
        "owner": "internal/server reports routes owner (recovery lane)",
    },
    {
        "rule": "The XLSX, DOCX, txt and PDF adapters map their columns and rows onto the same id, amount, kind and currency schema.",
        "why": "Each adapter is new and its supported layouts are not fixed yet.",
        "owner": "web/src/reports/inputs.ts owner (office lane)",
    },
    {
        "rule": "Undo removes the file the save call returned and leaves every original input untouched.",
        "why": "The shared contract fixes the request and the ok:true answer, not the exact file system postcondition.",
        "owner": "internal/server reports routes owner (recovery lane)",
    },
    {
        "rule": "The saved workbook writes text as inert literals, so a cell such as =SUM(1,2) cannot act as a formula.",
        "why": "The workbook shape is produced by the browser side report flow, which is not merged yet.",
        "owner": "web/src/App.tsx report UI owner (ui lane)",
    },
)


@dataclass(frozen=True)
class Issue:
    severity: str
    code: str
    message: str
    source: str = ""

    def as_dict(self) -> dict[str, str]:
        return {"severity": self.severity, "code": self.code, "message": self.message, "source": self.source}


@dataclass(frozen=True)
class Entry:
    identifier: str
    amount_cents: int
    currency: str
    kind: str
    status: str
    included: bool
    reference: str
    source_id: str

    def as_dict(self) -> dict[str, object]:
        return {
            "id": self.identifier,
            "amountCents": self.amount_cents,
            "currency": self.currency,
            "kind": self.kind,
            "status": self.status,
            "included": self.included,
            "reference": self.reference,
            "sourceId": self.source_id,
        }


@dataclass
class Record:
    """One input row and the status the review gives it."""

    identifier: str
    amount: str
    kind: str
    currency: str
    description: str
    file: str
    row: int
    reference: str
    source_id: str
    status: str = "rejected"
    cents: int = 0
    effective_cents: int = 0


@dataclass
class Review:
    records: list[Record] = field(default_factory=list)
    entries: list[Entry] = field(default_factory=list)
    issues: list[Issue] = field(default_factory=list)
    totals: list[dict[str, object]] = field(default_factory=list)
    sources: list[dict[str, str]] = field(default_factory=list)

    @property
    def included(self) -> list[Entry]:
        return [entry for entry in self.entries if entry.included]

    def total_cents(self, currency: str) -> int:
        return sum(entry.amount_cents for entry in self.included if entry.currency == currency)

    def entry_count(self, currency: str) -> int:
        return len([entry for entry in self.included if entry.currency == currency])

    def codes(self) -> list[str]:
        return [issue.code for issue in self.issues]

    def coverage(self) -> dict[str, dict[str, int]]:
        """Per file counts; every row is accounted for exactly once."""
        counts: dict[str, dict[str, int]] = {}
        for record in self.records:
            bucket = counts.setdefault(
                record.file,
                {"totalRows": 0, "includedRows": 0, "duplicateRows": 0, "conflictRows": 0, "rejectedRows": 0},
            )
            bucket["totalRows"] += 1
            if record.status == "included":
                bucket["includedRows"] += 1
            elif record.status == "duplicate":
                bucket["duplicateRows"] += 1
            elif record.status == "conflict":
                bucket["conflictRows"] += 1
            else:
                bucket["rejectedRows"] += 1
        for bucket in counts.values():
            accounted = bucket["includedRows"] + bucket["duplicateRows"] + bucket["conflictRows"] + bucket["rejectedRows"]
            bucket["accountedRows"] = accounted
            bucket["conserved"] = accounted == bucket["totalRows"]
        return counts

    def as_dict(self) -> dict[str, object]:
        return {
            "entries": [entry.as_dict() for entry in self.entries],
            "issues": [issue.as_dict() for issue in self.issues],
            "totals": self.totals,
            "sources": self.sources,
            "coverage": self.coverage(),
        }


def money_cents(raw: str) -> tuple[int | None, str | None]:
    """Parse a money literal into signed integer cents.

    Returns (cents, None) or (None, code) where code names the failure.
    """
    text = (raw or "").strip()
    if not text:
        return None, "amount-empty"
    negative = False
    body = text
    if body.startswith("(") and body.endswith(")"):
        negative = True
        body = body[1:-1]
    if body.startswith("-"):
        negative = not negative
        body = body[1:]
    elif body.endswith("-"):
        negative = not negative
        body = body[:-1]
    body = _MONEY_NOISE.sub("", body)
    if not re.search(r"[0-9]", body):
        return None, "amount-not-numeric"
    last_dot = body.rfind(".")
    last_comma = body.rfind(",")
    separator_index = -1
    if last_dot >= 0 and last_comma >= 0:
        separator_index = max(last_dot, last_comma)
    elif last_dot >= 0 or last_comma >= 0:
        separator = "." if last_dot >= 0 else ","
        index = max(last_dot, last_comma)
        trailing = len(body) - index - 1
        if body.count(separator) > 1:
            # Repeated separators only group thousands.
            separator_index = -1
        elif separator == "." and trailing == 3:
            # A lone dot with three digits is sub-cent precision, not thousands.
            return None, "amount-precision"
        elif separator == "," and trailing == 3:
            # A lone comma with three digits groups thousands.
            separator_index = -1
        else:
            separator_index = index
    if separator_index >= 0:
        whole = re.sub(r"[^0-9]", "", body[:separator_index])
        fraction = body[separator_index + 1 :]
        if not whole or not fraction.isdigit():
            return None, "amount-not-numeric"
        if len(fraction) > 2:
            return None, "amount-precision"
        cents = int(whole) * 100 + int((fraction + "00")[:2])
    else:
        digits = re.sub(r"[^0-9]", "", body)
        if not digits:
            return None, "amount-not-numeric"
        cents = int(digits) * 100
    return (-cents if negative else cents), None


def kind_of(raw: str) -> tuple[str, bool]:
    """The review kind for a source label, and whether it was recognised."""
    text = (raw or "").strip()
    if not text:
        return "charge", True
    if REFUND_PATTERN.search(text):
        return "refund", True
    if CHARGE_PATTERN.search(text):
        return "charge", True
    return "other", False


def effective_cents(amount_cents: int, kind: str) -> int:
    """A refund subtracts exactly once, whatever sign the source used."""
    return -abs(amount_cents) if kind == "refund" else amount_cents


def reference_for(filename: str, row: int) -> str:
    """The source reference shape the report keeps for every figure."""
    return f"{filename} {MIDDLE_DOT} row {row}"


def review_rows(rows: Sequence[object]) -> Review:
    """Review ledger rows with the documented rules.

    Each row is any object with identifier, amount, kind, currency,
    description, source_file and source_row attributes, for example
    ledger_fixtures.LedgerRow.
    """
    review = Review()
    groups: dict[str, list[Record]] = {}
    order: list[str] = []
    for index, row in enumerate(rows, start=1):
        filename = str(getattr(row, "source_file", ""))
        row_number = int(getattr(row, "source_row", 0) or index)
        identifier = str(getattr(row, "identifier", "") or "").strip()
        kind_text = str(getattr(row, "kind", "") or "")
        currency = str(getattr(row, "currency", "") or "").strip()
        amount_text = str(getattr(row, "amount", "") or "")
        record = Record(
            identifier=identifier,
            amount=amount_text,
            kind=kind_text,
            currency=currency,
            description=str(getattr(row, "description", "") or ""),
            file=filename,
            row=row_number,
            reference=reference_for(filename, row_number),
            source_id=f"S{index}",
        )
        review.sources.append({"id": record.source_id, "file": filename, "reference": record.reference})
        cents, failure = money_cents(amount_text)
        if failure is not None:
            record.status = "rejected"
            review.records.append(record)
            review.issues.append(Issue("error", failure, f'Amount "{amount_text}" cannot be read.', record.reference))
            continue
        kind, recognised = kind_of(kind_text)
        record.kind = kind
        record.cents = int(cents or 0)
        record.effective_cents = effective_cents(record.cents, kind)
        if not identifier:
            record.status = "rejected"
            review.records.append(record)
            review.issues.append(Issue("error", "missing-id", "The row has no identifier.", record.reference))
            continue
        if not recognised:
            review.issues.append(Issue("warning", "unrecognized-kind", f'Kind "{kind_text}" is not recognised.', record.reference))
        review.records.append(record)
        if identifier not in groups:
            groups[identifier] = []
            order.append(identifier)
        groups[identifier].append(record)

    for identifier in order:
        group = groups[identifier]
        signature = (group[0].effective_cents, group[0].currency, group[0].kind)
        if all((item.effective_cents, item.currency, item.kind) == signature for item in group):
            for position, item in enumerate(group):
                item.status = "included" if position == 0 else "duplicate"
                review.entries.append(
                    Entry(
                        identifier=item.identifier,
                        amount_cents=item.effective_cents,
                        currency=item.currency,
                        kind=item.kind,
                        status=item.status,
                        included=position == 0,
                        reference=item.reference,
                        source_id=item.source_id,
                    )
                )
            if len(group) > 1:
                review.issues.append(
                    Issue(
                        "info",
                        "duplicate-identical",
                        f'Identifier "{identifier}" appears {len(group)} times with identical figures; it was counted once.',
                    )
                )
        else:
            for item in group:
                item.status = "conflict"
                review.entries.append(
                    Entry(
                        identifier=item.identifier,
                        amount_cents=item.effective_cents,
                        currency=item.currency,
                        kind=item.kind,
                        status="conflict",
                        included=False,
                        reference=item.reference,
                        source_id=item.source_id,
                    )
                )
            review.issues.append(
                Issue(
                    "error",
                    "duplicate-conflict",
                    f'Identifier "{identifier}" appears {len(group)} times with conflicting figures; every version was excluded from the totals.',
                )
            )

    currencies: list[str] = []
    for entry in review.entries:
        if entry.included and entry.currency not in currencies:
            currencies.append(entry.currency)
    for currency in currencies:
        review.totals.append(
            {
                "currency": currency,
                "amountCents": review.total_cents(currency),
                "entryCount": review.entry_count(currency),
            }
        )
    return review
