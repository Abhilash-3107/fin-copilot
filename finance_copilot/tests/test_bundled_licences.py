"""The typefaces are shipped with the app, so their licences (SIL OFL 1.1) must ship too.

The OFL asks that the copyright notice and the licence text travel with the font files.
Instrument Sans is the interface face. The currency signs it lacks are two small subsets
in ui/public/fonts, from Geist and, for the signs Geist lacks, Noto Sans. The licences live
beside them, the UI build copies them next to the bundled UI, so the wheel carries them
as finance_copilot/ui_dist/fonts/.

Two checks per font: the source file exists (a checkout only), and the UI the server serves
holds it. The second is what CI's wheel run covers, with the tests copied outside the tree
and run against the installed wheel; in a checkout it looks at ui/dist when that is built.
"""
from __future__ import annotations

from pathlib import Path

import pytest
from source_tree import source_root

LICENCES = {
    "fonts/OFL-InstrumentSans.txt": "Copyright 2022 The Instrument Sans Project Authors",
    "fonts/OFL-Geist.txt": "Copyright 2024 The Geist Project Authors",
    "fonts/OFL-NotoSans.txt": "Copyright 2022 The Noto Project Authors",
}


def _assert_is_the_ofl(path: Path, copyright_line: str) -> None:
    text = path.read_text(encoding="utf-8")
    assert copyright_line in text
    assert "SIL OPEN FONT LICENSE Version 1.1" in text
    assert "PERMISSION & CONDITIONS" in text


@pytest.mark.parametrize(("licence", "copyright_line"), LICENCES.items())
def test_the_licence_is_in_the_ui_sources(licence: str, copyright_line: str) -> None:
    root = source_root()
    if root is None:
        pytest.skip("source tree only; the installed wheel is checked by the next test")
    _assert_is_the_ofl(root / "ui" / "public" / licence, copyright_line)


@pytest.mark.parametrize(("licence", "copyright_line"), LICENCES.items())
def test_the_served_ui_carries_the_licence(licence: str, copyright_line: str) -> None:
    import finance_copilot.main as app

    if app._BUNDLED_DIST.is_dir():
        served = app._BUNDLED_DIST  # an installed wheel: a missing licence fails here
    elif app._CHECKOUT_DIST.is_dir():
        served = app._CHECKOUT_DIST
    else:
        pytest.skip("the UI is not built (cd ui && npm run build)")
    _assert_is_the_ofl(served / licence, copyright_line)
