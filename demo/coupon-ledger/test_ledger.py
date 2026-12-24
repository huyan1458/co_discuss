import tempfile
import unittest
from pathlib import Path

from ledger import LedgerError, get_balance, init_db, redeem, seed_coupon


class CouponLedgerTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.db = Path(self.tmp.name) / "ledger.db"
        init_db(self.db)
        seed_coupon(self.db, "WELCOME100", 100)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_single_redeem(self) -> None:
        result = redeem(self.db, "WELCOME100", 40, "req-1")
        self.assertEqual(result["status"], "ok")
        self.assertFalse(result["replayed"])
        self.assertEqual(get_balance(self.db, "WELCOME100"), 60)

    def test_idempotent_retry(self) -> None:
        first = redeem(self.db, "WELCOME100", 30, "req-dup")
        second = redeem(self.db, "WELCOME100", 30, "req-dup")
        self.assertFalse(first["replayed"])
        self.assertTrue(second["replayed"])
        self.assertEqual(get_balance(self.db, "WELCOME100"), 70)

    def test_insufficient_balance(self) -> None:
        with self.assertRaises(LedgerError):
            redeem(self.db, "WELCOME100", 150, "req-big")
        self.assertEqual(get_balance(self.db, "WELCOME100"), 100)

    def test_invalid_amount(self) -> None:
        with self.assertRaises(LedgerError):
            redeem(self.db, "WELCOME100", 0, "req-zero")


if __name__ == "__main__":
    unittest.main()
