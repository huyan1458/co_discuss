"""Minimal coupon/credit ledger used in AI CoDiscuss live demos.

Intentionally contains two classic bugs for multi-model review demos:
1. TOCTOU race in redeem(): checks balance with SELECT before a separate UPDATE.
2. Idempotency check ignores whether coupon_code/amount match the original request.
"""
from contextlib import closing
from pathlib import Path
import sqlite3

SCHEMA_PATH = Path(__file__).with_name("schema.sql")


class LedgerError(Exception):
    """Domain error for invalid or rejected ledger operations."""


def init_db(db_path: str | Path) -> None:
    with closing(sqlite3.connect(db_path, timeout=5.0)) as conn:
        conn.executescript(SCHEMA_PATH.read_text(encoding="utf-8"))
        conn.commit()


def seed_coupon(db_path: str | Path, code: str, remaining: int) -> None:
    with closing(sqlite3.connect(db_path, timeout=5.0)) as conn:
        conn.execute(
            "INSERT OR REPLACE INTO coupons (code, remaining) VALUES (?, ?)",
            (code, remaining),
        )
        conn.commit()


def redeem(db_path: str | Path, code: str, amount: int, idempotency_key: str) -> dict:
    if amount <= 0:
        raise LedgerError("amount must be positive")
    if not idempotency_key:
        raise LedgerError("idempotency_key is required")

    with closing(sqlite3.connect(db_path, timeout=5.0)) as conn:
        conn.row_factory = sqlite3.Row
        existing = conn.execute(
            "SELECT idempotency_key, coupon_code, amount, status FROM redemptions WHERE idempotency_key = ?",
            (idempotency_key,),
        ).fetchone()
        if existing is not None:
            # Bug 2: does not verify coupon_code/amount match the original request.
            return {"idempotency_key": existing["idempotency_key"], "replayed": True, "status": existing["status"]}

        # Bug 1: non-atomic check-then-update (TOCTOU) allows concurrent over-redemption.
        row = conn.execute("SELECT remaining FROM coupons WHERE code = ?", (code,)).fetchone()
        if row is None or row["remaining"] < amount:
            raise LedgerError("insufficient balance")
        conn.commit()

        conn.execute("UPDATE coupons SET remaining = remaining - ? WHERE code = ?", (amount, code))
        conn.execute(
            "INSERT INTO redemptions (idempotency_key, coupon_code, amount, status) VALUES (?, ?, ?, 'ok')",
            (idempotency_key, code, amount),
        )
        conn.commit()
    return {"idempotency_key": idempotency_key, "replayed": False, "status": "ok"}


def get_balance(db_path: str | Path, code: str) -> int:
    with closing(sqlite3.connect(db_path, timeout=5.0)) as conn:
        row = conn.execute("SELECT remaining FROM coupons WHERE code = ?", (code,)).fetchone()
        if row is None:
            raise LedgerError("coupon not found")
        return int(row[0])
