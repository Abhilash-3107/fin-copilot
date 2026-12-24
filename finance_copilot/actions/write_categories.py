"""The category list and what is filed under it."""
from __future__ import annotations

from pydantic import BaseModel, Field

from finance_copilot.actions.errors import ActionError
from finance_copilot.actions.registry import ActionInput, action, in_summary
from finance_copilot.actions.write_common import category_refusals, count
from finance_copilot.db.queries.categories import (
    add_category,
    add_subcategory,
    merge_subcategory,
    rename_subcategory,
)
from finance_copilot.db.queries.taxonomy import dismiss_duplicate, map_orphan_subcategory


def _name(conn, category_id: str) -> str | None:
    row = conn.execute("SELECT name FROM categories WHERE id = ?", (category_id,)).fetchone()
    return None if row is None else row["name"]


class _Category(BaseModel):
    id: str
    name: str
    parent_id: str | None


@action(name="create_category", effect="write", summary="Add a category",
        tier="change", destructive=False, idempotent=True, always=True)
class CreateCategory:
    class Input(ActionInput):
        name: str = Field(description="The new category's name")

    Output = _Category

    @staticmethod
    def apply(conn, inp, change) -> _Category:
        with category_refusals():
            created = add_category(conn, inp.name)
        change.summary = f"Added the category {in_summary(created['name'])}"
        return _Category(**created)


@action(name="create_subcategory", effect="write", summary="Add a subcategory under a category",
        tier="change", destructive=False, idempotent=True, always=True)
class CreateSubcategory:
    class Input(ActionInput):
        parent_id: str = Field(description="A category's id, from list_categories")
        name: str = Field(description="The new subcategory's name")

    Output = _Category

    @staticmethod
    def apply(conn, inp, change) -> _Category:
        with category_refusals():
            created = add_subcategory(conn, inp.parent_id, inp.name)
        change.summary = f"Added {in_summary(created['name'])} under {in_summary(_name(conn, inp.parent_id))}"
        return _Category(**created)


@action(name="rename_subcategory", effect="write", summary="Rename a subcategory",
        tier="change", destructive=False, idempotent=True, always=True)
class RenameSubcategory:
    class Input(ActionInput):
        category_id: str = Field(description="A subcategory's id, from list_categories")
        name: str = Field(description="The new name")

    Output = _Category

    @staticmethod
    def apply(conn, inp, change) -> _Category:
        was = _name(conn, inp.category_id)
        with category_refusals():
            updated = rename_subcategory(conn, inp.category_id, inp.name)
        change.summary = f"Renamed {in_summary(was)} to {in_summary(updated['name'])}"
        return _Category(**updated)


@action(name="merge_subcategories", effect="write", summary="Merge one subcategory into another",
        tier="change", destructive=True, idempotent=True)
class MergeSubcategories:
    class Input(ActionInput):
        source_id: str = Field(description="The subcategory that goes away, by its id from list_categories")
        target_id: str = Field(description="The subcategory that takes its transactions, by id")

    class Output(BaseModel):
        merged_into: str
        moved: int

    @staticmethod
    def apply(conn, inp, change) -> MergeSubcategories.Output:
        source, target = _name(conn, inp.source_id), _name(conn, inp.target_id)
        with category_refusals():
            result = merge_subcategory(conn, inp.source_id, inp.target_id)
        change.summary = f"Merged {in_summary(source)} into {in_summary(target)}"
        return MergeSubcategories.Output(**result)


@action(name="dismiss_lookalike", effect="write", summary="Keep two look-alike subcategories apart",
        tier="change", destructive=False, idempotent=True)
class DismissLookalike:
    class Input(ActionInput):
        keep_id: str = Field(description="One subcategory's id, from list_categories")
        merge_id: str = Field(description="The other's id")

    class Output(BaseModel):
        pass

    @staticmethod
    def apply(conn, inp, change) -> DismissLookalike.Output:
        keep, other = _name(conn, inp.keep_id), _name(conn, inp.merge_id)
        if keep is None or other is None:
            raise ActionError("not_found", "Subcategory not found")
        dismiss_duplicate(conn, inp.keep_id, inp.merge_id)
        change.summary = f"Kept {in_summary(keep)} and {in_summary(other)} apart"
        return DismissLookalike.Output()


@action(name="map_orphan", effect="write", summary="File transactions with a missing subcategory under a real one",
        tier="change", destructive=True, idempotent=True)
class MapOrphan:
    class Input(ActionInput):
        category_id: str = Field(description="The category's id, from list_categories")
        name: str = Field(description="The missing subcategory's name, from list_categories (missing_subcategories)")
        target_id: str = Field(description="The subcategory to file them under, by id")

    class Output(BaseModel):
        moved: int

    @staticmethod
    def apply(conn, inp, change) -> MapOrphan.Output:
        target = _name(conn, inp.target_id)
        with category_refusals():
            moved = map_orphan_subcategory(conn, inp.category_id, inp.name, inp.target_id)
        change.summary = f"Moved {count(moved, 'transaction')} from {in_summary(inp.name)} to {in_summary(target)}"
        return MapOrphan.Output(moved=moved)
