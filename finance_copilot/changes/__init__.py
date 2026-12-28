"""Change sets: every edit is recorded as it happens, and can be undone.

    from finance_copilot import changes
    out, change_id = changes.apply_now(conn, "add_note", {"transaction_id": t, "note": "rent"})
    changes.undo(conn, change_id)

recorder.py records the rows a change writes, engine.py runs actions under it (at once, or
proposed and then approved), permissions.py says what may be approved for good, restore.py puts
rows back, view.py says in words what a change did and store.py holds the two tables. How to
write an action is described in actions/registry.py.

The names are loaded on first use: the database layer imports `changes.store`, which must
not import the actions (and through them the database layer again).
"""
from __future__ import annotations

_EXPORTS = {
    "apply_now": "engine", "propose": "engine", "decide": "engine", "carrying": "engine",
    "Change": "engine", "propose_or_apply": "engine", "replace_earlier": "engine", "Submitted": "engine", "Decided": "engine",
    "undo": "restore", "Undone": "restore",
    "list_changes": "view", "get_change": "view", "waiting": "view", "outcome": "view",
    "prune": "store",
}

__all__ = sorted(_EXPORTS)


def __getattr__(name: str):
    from importlib import import_module

    if name not in _EXPORTS:
        raise AttributeError(name)
    value = getattr(import_module(f"{__name__}.{_EXPORTS[name]}"), name)
    globals()[name] = value
    return value
