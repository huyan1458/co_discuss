# coupon-ledger

Minimal SQLite coupon redemption ledger (~120 lines) for AI CoDiscuss live demos.

## Files

- `schema.sql`: `coupons` and `redemptions` table definitions.
- `ledger.py`: `init_db`, `seed_coupon`, `redeem`, and `get_balance`.
- `test_ledger.py`: Baseline `unittest` suite (passing out of the box).

## Run tests

```sh
python -m unittest
```

## Contract

- `redeem(db_path, code, amount, idempotency_key)` must reject `amount <= 0` or empty `idempotency_key`.
- Concurrent redemptions must never drive `remaining` below `0`.
- Reusing an `idempotency_key` with a different `coupon_code` or `amount` must be rejected.
