"""Ingest balance handling: artifact rows become statement metadata, continuity checks."""
from __future__ import annotations

import sqlite3
import tempfile
from datetime import date
from pathlib import Path
from unittest.mock import patch

import pytest

from finance_copilot.db.connection import init_db
from finance_copilot.db.queries.accounts import resolve_account
from finance_copilot.models.transaction import Transaction
from finance_copilot.pipeline.ingest import (
    _split_balance_artifacts,
    check_continuity,
    ingest_pdf,
    is_balance_artifact,
)


def _make_conn() -> sqlite3.Connection:
    conn = sqlite3.connect(":memory:", check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")
    init_db(conn)
    return conn


def _txn(desc, amount=100.0, dc="credit", balance=None, day=1):
    return Transaction(
        txn_date=date(2026, 5, day), amount=amount, debit_credit=dc,
        raw_description=desc, running_balance=balance,
    )


class TestBalanceArtifactDetection:
    @pytest.mark.parametrize("desc", [
        "OPENING BALANCE ...",
        "Opening Balance",
        "  opening balance",
        "CLOSING BALANCE",
        "Balance B/F",
        "B/F",
        "Balance Brought Forward",
        "Balance Carried Forward",
        "C/F 12,345.00",
    ])
    def test_artifact_rows_detected(self, desc):
        assert is_balance_artifact(_txn(desc))

    @pytest.mark.parametrize("desc", [
        # Interest lines mention "Closing Balance" mid-description; they are real income.
        "Int.Pd:3250508074:01-01-2026 to 31-03-2026 Closing Balance",
        "UPI/OPENING BALANCE STORE/123/UPI",  # merchant name containing the phrase, not anchored
        "UPI/ZOMATO/12345/UPI",
        "NEFT CR SALARY OPENING",
    ])
    def test_real_rows_not_detected(self, desc):
        assert not is_balance_artifact(_txn(desc))


class TestSplitBalanceArtifacts:
    def test_opening_artifact_sets_opening_and_is_removed(self):
        parsed = [
            _txn("OPENING BALANCE ...", amount=65378.0, balance=65378.0),
            _txn("UPI/ZOMATO/1/UPI", amount=200.0, dc="debit", balance=65178.0),
        ]
        txns, opening, closing = _split_balance_artifacts(parsed)
        assert [t.raw_description for t in txns] == ["UPI/ZOMATO/1/UPI"]
        assert opening == 65378.0
        assert closing == 65178.0

    def test_opening_computed_from_first_txn_when_no_artifact(self):
        parsed = [
            _txn("UPI/ZOMATO/1/UPI", amount=200.0, dc="debit", balance=65178.0),
            _txn("NEFT CR SALARY", amount=1000.0, dc="credit", balance=66178.0),
        ]
        txns, opening, closing = _split_balance_artifacts(parsed)
        assert len(txns) == 2
        assert opening == pytest.approx(65378.0)  # 65178 + 200 undone debit
        assert closing == 66178.0

    def test_closing_artifact_wins_over_last_txn(self):
        parsed = [
            _txn("UPI/ZOMATO/1/UPI", amount=200.0, dc="debit", balance=65178.0),
            _txn("CLOSING BALANCE", amount=65178.0, balance=65178.5),
        ]
        txns, _, closing = _split_balance_artifacts(parsed)
        assert len(txns) == 1
        assert closing == 65178.5

    def test_no_balances_available(self):
        parsed = [_txn("UPI/ZOMATO/1/UPI", amount=200.0, dc="debit")]
        txns, opening, closing = _split_balance_artifacts(parsed)
        assert len(txns) == 1
        assert opening is None
        assert closing is None

    def test_newest_first_statement_by_dates(self):
        # Some banks print rows newest-first; dates reveal the direction.
        parsed = [
            _txn("NEFT CR SALARY", amount=1000.0, dc="credit", balance=66178.0, day=20),
            _txn("UPI/ZOMATO/1/UPI", amount=200.0, dc="debit", balance=65178.0, day=5),
        ]
        txns, opening, closing = _split_balance_artifacts(parsed)
        assert [t.txn_date.day for t in txns] == [5, 20]
        assert opening == pytest.approx(65378.0)
        assert closing == 66178.0

    def test_newest_first_single_day_statement_by_chain(self):
        # All rows on one day: dates say nothing, the running-balance chain does.
        # Chronological truth: 65378 -200-> 65178 +1000-> 66178, printed reversed.
        parsed = [
            _txn("NEFT CR SALARY", amount=1000.0, dc="credit", balance=66178.0, day=7),
            _txn("UPI/ZOMATO/1/UPI", amount=200.0, dc="debit", balance=65178.0, day=7),
        ]
        txns, opening, closing = _split_balance_artifacts(parsed)
        assert opening == pytest.approx(65378.0)
        assert closing == 66178.0


def _fake_parser(rows, bank="fake", account_ref=None):
    from finance_copilot.parsers.base import StatementParser

    class FakeParser(StatementParser):
        bank_name = bank
        version = "1"

        def detect(self, path, password=None):
            return True

        def parse(self, path, password=None):
            return rows

        def extract_account_ref(self, path, password=None):
            return account_ref

    return FakeParser()


def _ingest(conn, rows, content: bytes, bank="fake", account_ref=None):
    with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as tmp:
        tmp.write(content)
        path = tmp.name
    try:
        parser = _fake_parser(rows, bank=bank, account_ref=account_ref)
        with patch("finance_copilot.pipeline.ingest.detect_parser", return_value=parser):
            return ingest_pdf(path, conn=conn)
    finally:
        Path(path).unlink()


class TestIngestBalances:
    def test_artifact_row_not_persisted_and_balances_stored(self):
        conn = _make_conn()
        stmt = _ingest(conn, [
            _txn("OPENING BALANCE ...", amount=65378.0, balance=65378.0),
            _txn("UPI/ZOMATO/1/UPI", amount=200.0, dc="debit", balance=65178.0, day=5),
        ], b"%PDF balances")

        descs = [r[0] for r in conn.execute("SELECT raw_description FROM transactions").fetchall()]
        assert descs == ["UPI/ZOMATO/1/UPI"]
        row = conn.execute(
            "SELECT opening_balance, closing_balance, period_start FROM statements WHERE id=?",
            (stmt.id,),
        ).fetchone()
        assert row["opening_balance"] == 65378.0
        assert row["closing_balance"] == 65178.0
        # Artifact row must not define the statement period either.
        assert row["period_start"] == "2026-05-05"
        conn.close()

    def test_statement_of_only_artifact_rows_rejected(self):
        conn = _make_conn()
        with pytest.raises(ValueError, match="No transactions were found"):
            _ingest(conn, [_txn("OPENING BALANCE", amount=100.0, balance=100.0)], b"%PDF only artifact")
        conn.close()


class TestContinuityCheck:
    def _seed_statement(self, conn, month, start, end, opening, closing,
                        bank="fake", account_ref=None, printed=(None, None)):
        # In the account ingest would put it: the same resolution, not a copy of it.
        account_id, _ = resolve_account(conn, bank, account_ref)
        conn.execute(
            """INSERT INTO statements (id, bank_name, parser_version, statement_month,
               period_start, period_end, opening_balance, closing_balance, account_ref, account_id,
               printed_start, printed_end)
               VALUES (?, ?, '1', ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (f"s-{bank}-{month}", bank, month, start, end, opening, closing, account_ref, account_id, *printed),
        )
        conn.commit()

    def test_matching_neighbours_produce_no_warnings(self):
        conn = _make_conn()
        self._seed_statement(conn, "2026-04", "2026-04-01", "2026-04-30", 46000.0, 90349.69)
        stmt = _ingest(conn, [
            _txn("UPI/ZOMATO/512345678901/UPI", amount=100.0, dc="debit", balance=90249.69),
        ], b"%PDF may")
        assert check_continuity(conn, stmt) == []
        conn.close()

    def test_gap_against_previous_statement_warns(self):
        conn = _make_conn()
        self._seed_statement(conn, "2026-03", "2026-03-01", "2026-03-31", 50000.0, 45994.25)
        stmt = _ingest(conn, [
            _txn("UPI/ZOMATO/512345678901/UPI", amount=100.0, dc="debit", balance=90249.69),
        ], b"%PDF may after gap")
        warnings = check_continuity(conn, stmt)
        assert len(warnings) == 1
        assert "Mar 2026 statement's closing balance" in warnings[0]
        assert "2026-03" not in warnings[0]
        assert "missing" in warnings[0]
        conn.close()

    def test_a_neighbour_is_named_by_its_dates_the_way_the_statement_list_writes_them(self):
        conn = _make_conn()
        self._seed_statement(conn, "2026-03", "2026-03-01", "2026-03-10", 50000.0, 45994.25)
        stmt = _ingest(conn, [
            _txn("UPI/ZOMATO/512345678901/UPI", amount=100.0, dc="debit", balance=90249.69),
        ], b"%PDF may after a part month")
        (warning,) = check_continuity(conn, stmt)
        assert "the 1 Mar to 10 Mar statement's closing balance" in warning

    def test_a_neighbour_with_a_printed_period_is_named_by_it(self):
        conn = _make_conn()
        self._seed_statement(conn, "2026-03", "2026-03-02", "2026-03-09", 50000.0, 45994.25,
                             printed=("2026-03-01", "2026-03-10"))
        stmt = _ingest(conn, [
            _txn("UPI/ZOMATO/512345678901/UPI", amount=100.0, dc="debit", balance=90249.69),
        ], b"%PDF may after a printed part month")
        (warning,) = check_continuity(conn, stmt)
        assert "the 1 Mar to 10 Mar statement's closing balance" in warning

    def test_a_printed_period_names_the_neighbour_and_a_whole_month_is_just_the_month(self):
        from finance_copilot.pipeline.ingest import statement_span

        def row(**kw):
            base = {"statement_month": "2026-10", "period_start": "2026-10-03", "period_end": "2026-10-28",
                    "printed_start": None, "printed_end": None}
            return base | kw

        # Payments inside one month and no printed period: the month.
        assert statement_span(row()) == "Oct 2026"
        # A printed whole month: the month; a printed part of one: its days.
        assert statement_span(row(printed_start="2026-10-01", printed_end="2026-10-31")) == "Oct 2026"
        assert statement_span(row(printed_start="2026-10-01", printed_end="2026-10-15")) == "1 Oct to 15 Oct"
        # Across months, and across years (the year is written then).
        assert statement_span(row(printed_start="2026-10-05", printed_end="2026-11-15")) == "5 Oct to 15 Nov"
        assert statement_span(row(period_start="2025-12-20", period_end="2026-01-10")) == "20 Dec 2025 to 10 Jan 2026"
        # A message that must tell statements apart keeps a month name for a whole month only.
        assert statement_span(row(), exact_days=True) == "3 Oct to 28 Oct"
        assert statement_span(row(period_start="2026-10-01", period_end="2026-10-31"), exact_days=True) == "Oct 2026"
        # Neither: the month it is filed under.
        assert statement_span(row(period_start=None, period_end=None)) == "Oct 2026"

    def test_a_negative_balance_puts_the_sign_before_the_rupee_sign(self):
        # An overdrawn account closes below zero. "₹-1,234.00" would slip past
        # the privacy mask, which looks for a sign before the rupee sign.
        conn = _make_conn()
        self._seed_statement(conn, "2026-03", "2026-03-01", "2026-03-31", 50000.0, -1234.0)
        stmt = _ingest(conn, [
            _txn("UPI/ZOMATO/512345678901/UPI", amount=100.0, dc="debit", balance=90249.69),
        ], b"%PDF may after overdraft")
        (warning,) = check_continuity(conn, stmt)
        assert "-₹1,234.00" in warning
        assert "₹-" not in warning
        conn.close()

    def test_a_large_balance_is_grouped_the_way_the_interface_writes_it(self):
        conn = _make_conn()
        self._seed_statement(conn, "2026-03", "2026-03-01", "2026-03-31", 50000.0, 107775.0)
        stmt = _ingest(conn, [
            _txn("UPI/ZOMATO/512345678901/UPI", amount=100.0, dc="debit", balance=90249.69),
        ], b"%PDF may large balance")
        (warning,) = check_continuity(conn, stmt)
        assert "₹1,07,775.00" in warning
        conn.close()

    def test_gap_against_next_statement_warns_on_out_of_order_upload(self):
        conn = _make_conn()
        self._seed_statement(conn, "2026-05", "2026-05-01", "2026-05-31", 90349.69, 90770.41)
        stmt = _ingest(conn, [
            # March statement uploaded after May; closing doesn't meet May's opening.
            Transaction(txn_date=date(2026, 3, 10), amount=100.0, debit_credit="debit",
                        raw_description="UPI/ZOMATO/1/UPI", running_balance=46094.25),
        ], b"%PDF march late")
        warnings = check_continuity(conn, stmt)
        assert len(warnings) == 1
        assert "May 2026 statement's opening balance" in warnings[0]
        assert "2026-05" not in warnings[0]
        conn.close()

    def test_other_bank_statements_are_not_neighbours(self):
        conn = _make_conn()
        # HDFC April closes at a completely different figure; a Kotak-May upload
        # must not be checked against it.
        self._seed_statement(conn, "2026-04", "2026-04-01", "2026-04-30",
                             10000.0, 12345.0, bank="hdfc")
        stmt = _ingest(conn, [
            _txn("UPI/ZOMATO/512345678901/UPI", amount=100.0, dc="debit", balance=90249.69),
        ], b"%PDF cross bank", bank="fake")
        assert check_continuity(conn, stmt) == []
        conn.close()

    def test_same_bank_different_account_is_not_a_neighbour(self):
        conn = _make_conn()
        self._seed_statement(conn, "2026-04", "2026-04-01", "2026-04-30",
                             10000.0, 12345.0, bank="fake", account_ref="1111222233")
        stmt = _ingest(conn, [
            _txn("UPI/ZOMATO/512345678901/UPI", amount=100.0, dc="debit", balance=90249.69),
        ], b"%PDF second account", bank="fake", account_ref="9999888877")
        assert check_continuity(conn, stmt) == []
        conn.close()

    def test_same_account_mismatch_still_warns(self):
        conn = _make_conn()
        self._seed_statement(conn, "2026-04", "2026-04-01", "2026-04-30",
                             10000.0, 12345.0, bank="fake", account_ref="1111222233")
        stmt = _ingest(conn, [
            _txn("UPI/ZOMATO/512345678901/UPI", amount=100.0, dc="debit", balance=90249.69),
        ], b"%PDF same account gap", bank="fake", account_ref="1111222233")
        warnings = check_continuity(conn, stmt)
        assert len(warnings) == 1
        assert "Apr 2026 statement's closing balance" in warnings[0]
        conn.close()

    def test_unknown_balances_stay_silent(self):
        conn = _make_conn()
        self._seed_statement(conn, "2026-04", "2026-04-01", "2026-04-30", None, None)
        stmt = _ingest(conn, [
            _txn("UPI/ZOMATO/1/UPI", amount=100.0, dc="debit"),
        ], b"%PDF no balances")
        assert check_continuity(conn, stmt) == []
        conn.close()


class TestAccountRefExtraction:
    def _extract(self, header_text):
        from unittest.mock import MagicMock

        from finance_copilot.parsers.banks.kotak import KotakParser

        page = MagicMock()
        page.extract_text.return_value = header_text
        pdf = MagicMock()
        pdf.pages = [page]
        pdf.__enter__ = lambda s: pdf
        pdf.__exit__ = lambda s, *a: False
        with patch("pdfplumber.open", return_value=pdf):
            return KotakParser().extract_account_ref("whatever.pdf")

    @pytest.mark.parametrize("text,expected", [
        ("Kotak Mahindra Bank\nAccount No. 3250508074\nStatement", "3250508074"),
        ("A/c Number: XXXX-1234", "XXXX-1234"),
        ("account # 1234567890 savings", "1234567890"),
        ("Statement of account for May", None),  # no number present
        ("", None),
    ])
    def test_header_patterns(self, text, expected):
        assert self._extract(text) == expected

    def test_unreadable_pdf_returns_none(self):
        from finance_copilot.parsers.banks.kotak import KotakParser

        assert KotakParser().extract_account_ref("/nonexistent/file.pdf") is None


class TestUploadRouteWarnings:
    def test_upload_response_includes_continuity_warnings(self):
        from finance_copilot.api.deps import get_db as api_get_db
        from finance_copilot.main import app

        conn = _make_conn()
        account_id, _ = resolve_account(conn, "fake", None)
        conn.execute(
            """INSERT INTO statements (id, bank_name, parser_version, statement_month,
               period_start, period_end, opening_balance, closing_balance, account_id)
               VALUES ('s-apr', 'fake', '1', '2026-04', '2026-04-01', '2026-04-30', 46000.0, 12345.0, ?)""",
            (account_id,),
        )
        conn.commit()
        app.dependency_overrides[api_get_db] = lambda: conn
        try:
            from fastapi.testclient import TestClient

            client = TestClient(app)
            rows = [_txn("UPI/ZOMATO/512345678901/UPI", amount=100.0, dc="debit", balance=90249.69)]
            # The sorting job an upload queues opens its own connection to the
            # real db path; this test is about the warnings, so it must not run.
            with patch("finance_copilot.pipeline.ingest.detect_parser", return_value=_fake_parser(rows)), \
                    patch("finance_copilot.api.routes.annotations._run_annotation_job"):
                resp = client.post(
                    "/api/statements/upload",
                    files={"file": ("stmt.pdf", b"%PDF warn test", "application/pdf")},
                )
            assert resp.status_code == 200
            body = resp.json()
            assert body["opening_balance"] == pytest.approx(90349.69)
            assert len(body["warnings"]) == 1
            assert "Apr 2026 statement's closing balance" in body["warnings"][0]
        finally:
            app.dependency_overrides.pop(api_get_db, None)
            conn.close()


class TestLockedPdf:
    def _ingest_locked(self, password):
        from pdfminer.pdfdocument import PDFPasswordIncorrect
        from pdfplumber.utils.exceptions import PdfminerException

        from finance_copilot.pipeline.ingest import PasswordRequiredError

        conn = _make_conn()
        with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as tmp:
            tmp.write(b"%PDF locked " + (password or "none").encode())
            path = tmp.name
        try:
            with patch(
                "finance_copilot.pipeline.ingest.pdfplumber.open",
                side_effect=PdfminerException(PDFPasswordIncorrect()),
            ), pytest.raises(PasswordRequiredError) as exc_info:
                ingest_pdf(path, password=password, conn=conn)
        finally:
            Path(path).unlink()
            conn.close()
        return exc_info.value

    def test_missing_password_asks_for_one(self):
        err = self._ingest_locked(None)
        assert "password-protected" in str(err)
        assert not err.password_given

    def test_wrong_password_says_so(self):
        err = self._ingest_locked("nope")
        assert "didn't unlock" in str(err)
        assert err.password_given
