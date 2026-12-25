# Official Showcase Assets (Block 1)

This directory holds the self-contained demo showcase assets used for both:
- Read-only replay snapshots on `share.codiscuss.com` (resume first link), and
- Pinned completed sample rooms inside the dedicated-machine trial workspace (Blocks 2–3).

## Contents

- `flagship-coupon-ledger.json` — 7-message `tri-model-dev` flagship script (`demo/coupon-ledger`). Keeps the critical diff inline in the review message and references the interactive `.html` attachment so it renders cleanly inside `share.codiscuss.com`.
- `backup-architecture-council.json` — 6-message `decision-council` blind-round discussion script.
- `stress-test-report.html` — Standalone, zero-external-dependency interactive concurrency comparison attachment compatible with the `/frame` sandbox.
- `starter-prompts.json` — Bilingual configuration for the 3 empty-room quick-start topic chips (consumed by the trial frontend; `fill_composer`, `auto_send: false`, `all_empty_rooms`).

## Note

These files are local templates only. Publishing to `share.codiscuss.com` requires explicit owner approval.
