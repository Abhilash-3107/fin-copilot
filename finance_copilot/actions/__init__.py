"""Actions: what the app can do, as named operations with typed input and output.

    from finance_copilot.actions import actions, run
    run(conn, "search_payments", {"filter": {"payee": "blue tokai"}})

See registry.py for the interface, results.py for the shape of an answer and filters.py for
the payment filter. Importing the package registers every action.
"""
from finance_copilot.actions import (  # noqa: F401
    ask,
    read_app,
    read_ledger,
    read_payments,
    read_people,
    write_accounts,
    write_categories,
    write_groups,
    write_labels,
    write_months,
    write_outside,
    write_payees,
    write_people,
    write_rules,
    write_statements,
    write_transactions,
)
from finance_copilot.actions.errors import ActionError
from finance_copilot.actions.filters import Period, TransactionFilter, ledger_link
from finance_copilot.actions.registry import Action, action, actions, get_action, parse_input, run
from finance_copilot.actions.results import Result

__all__ = [
    "Action", "ActionError", "Period", "Result", "TransactionFilter",
    "action", "actions", "get_action", "ledger_link", "parse_input", "run",
]
