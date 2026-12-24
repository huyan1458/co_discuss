CREATE TABLE IF NOT EXISTS coupons (
    code TEXT PRIMARY KEY,
    remaining INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS redemptions (
    idempotency_key TEXT PRIMARY KEY,
    coupon_code TEXT NOT NULL,
    amount INTEGER NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
