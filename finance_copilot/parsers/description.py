"""The one grammar for bank transaction descriptions.

Every consumer that needs structure out of a raw description (UPI metadata,
counterparty identity, embed text) reads a ParsedDescription from here instead
of splitting the string itself. Banks change their layouts (Kotak inserted an
IFSC bank prefix into UPI lines in June 2026 and shortened the payee field by a
character); with one parser that is one fix, plus a version bump that makes the
app re-derive everything stored from the old parse (see pipeline/derived.py).

Parsing is by token class, not position:
    UPI/<counterparty>[/<qualifier>...]/<ref>[/<note...>] [(Value Date: ...)]
  - the counterparty is always the first token after the rail head,
  - the reference is the first later run of 6+ digits,
  - tokens between counterparty and reference are qualifiers; a 4-letter
    token right before the reference is the IFSC bank prefix (Kotak sometimes
    prints it lowercase: "utib"),
  - any other qualifiers are the rest of a payee name that contains '/'
    ("UPI/M/S.HARRISONS /ICIC/<ref>", i.e. "Messrs Harrisons"),
  - everything after the reference is the note (re-joined: notes may hold '/').

Other banks order the same parts differently, and those orders are told apart by
what stands where, never by the bank's name (_other_order):
    [<full name> ]UPI/<name, cut>/<vpa>/<note>/<bank>/<ref>/<id>      ICICI
    [TO TRANSFER-]UPI/DR|CR|P2A|P2M/<ref>/<name>/<bank, vpa, note>    SBI, Axis
    UPI-<name>-<vpa>-<ifsc>-<ref>[-<note>]                            HDFC

Non-UPI rails (NEFT/IMPS/POS/ATM/...) are returned as rail "other" with no
structure: stripping their refs and dates was evaluated (E5, 2026-07-02) and
rejected for retrieval, so they stay verbatim.
"""
from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass

# Bump whenever parse output for an existing description can change. Stored in
# app_settings; a mismatch on startup re-derives upi_meta and counterparty_key
# for every stored transaction (pipeline/derived.py). A migration that repairs
# raw descriptions deletes the stored value instead of bumping this.
DESCRIPTION_PARSER_VERSION = 4

SHAPE_UNRECOGNIZED = "unrecognized"

_RAIL_HEADS = {"UPI": "upi", "REV-UPI": "upi_reversal"}

_REF_RE = re.compile(r"^\d{6,}$")
# IFSC bank prefix, e.g. YESB, HDFC, AIRP, SBIN, and lowercase "utib" as Kotak
# sometimes prints it. Only trusted in the slot right before the reference.
_BANK_RE = re.compile(r"^[A-Za-z]{4}$")
# An uppercase bank-like token anywhere else means the layout is ambiguous.
_STRICT_BANK_RE = re.compile(r"^[A-Z]{4}$")
# name@provider with a real provider handle (2+ letters): rejects order ids like
# 'Oid4002002454@A' that merely contain an '@'.
_VPA_RE = re.compile(r"^[\w.\-]{2,}@[A-Za-z]{2,}\w*$")
_VALUE_DATE_RE = re.compile(r"\s*\(\s*Value Date:\s*([^)]*)\)\s*$", re.IGNORECASE)


# The UPI reference (RRN) is twelve digits; a wrapped line can put a space in it.
_RRN_RE = re.compile(r"^\d{12}$")
_NAME_VPA_RE = re.compile(r"^(?P<lead>.*?)\s*\bUPI/(?P<rest>[^/]+/[^/]*@.*)$", re.IGNORECASE | re.DOTALL)
_FLAGGED_RE = re.compile(
    r"^(?:(?:TO|BY)\s+TRANSFER\s*-\s*)?UPI/(?:DR|CR|P2A|P2M)/(?P<rest>.+)$", re.IGNORECASE | re.DOTALL
)
_DASHED_RE = re.compile(
    r"^UPI-(?P<name>.+?)-(?P<vpa>\S+@\s?\S+?)-(?P<bank>[A-Z]{4})0[A-Z0-9]{6}-(?P<ref>\d{12})(?:-(?P<note>.*))?$",
    re.IGNORECASE | re.DOTALL,
)

SHAPE_NAME_VPA = "upi/name/vpa/note/bank/ref"
SHAPE_FLAGGED = "upi/flag/ref/name"
SHAPE_DASHED = "upi-name-vpa-ifsc-ref"


@dataclass(frozen=True)
class ParsedDescription:
    rail: str                   # "upi", "upi_reversal", "other"
    shape: str                  # e.g. "upi/name/ref/note", "upi/name/bank/ref/note", "unrecognized"
    counterparty: str | None    # payee as printed, whitespace-collapsed (case preserved)
    bank_code: str | None       # IFSC prefix between payee and reference
    ref: str | None             # UPI reference number
    vpa: str | None             # counterparty VPA, when a token is one
    note_raw: str | None        # text after the reference, value-date trailer removed
    note: str | None            # note_raw unless it is boilerplate noise, the VPA, or the ref
    value_date: str | None      # from a trailing "(Value Date: dd-Mon-yy)"

    @property
    def is_upi(self) -> bool:
        return self.rail in ("upi", "upi_reversal")


def _collapse(text: str) -> str:
    return " ".join(text.split())


_OTHER = ParsedDescription(
    rail="other", shape="other", counterparty=None, bank_code=None, ref=None,
    vpa=None, note_raw=None, note=None, value_date=None,
)


def parse_description(raw: str | None, noise_keywords: Iterable[str] = ()) -> ParsedDescription:
    """Parse a raw bank description into its structured parts. Never raises."""
    text = (raw or "").strip()
    value_date = None
    m = _VALUE_DATE_RE.search(text)
    if m:
        value_date = m.group(1).strip() or None
        text = text[: m.start()].rstrip()

    other = _other_order(text, noise_keywords, value_date)
    if other is not None:
        return other

    tokens = text.split("/")
    rail = _RAIL_HEADS.get(tokens[0].strip().upper())
    if rail is None or len(tokens) < 2:
        return _OTHER

    counterparty = _collapse(tokens[1]) or None
    rest = [t.strip() for t in tokens[2:]]

    ref_idx = next((i for i, t in enumerate(rest) if _REF_RE.match(t)), None)
    # The payee token itself can be the VPA (UPI/name@bank/...).
    vpa = next((t for t in [counterparty or "", *rest] if _VPA_RE.match(t)), None)

    if ref_idx is None:
        note_raw = "/".join(t for t in rest if t) or None
        return ParsedDescription(
            rail=rail, shape=SHAPE_UNRECOGNIZED, counterparty=counterparty, bank_code=None,
            ref=None, vpa=vpa, note_raw=note_raw,
            note=_clean_note(note_raw, noise_keywords, vpa, None), value_date=value_date,
        )

    qualifiers = [t for t in rest[:ref_idx] if t]
    ref = rest[ref_idx]
    note_raw = "/".join(rest[ref_idx + 1 :]).strip() or None

    bank_code = None
    head = "upi" if rail == "upi" else "rev-upi"
    if qualifiers and _BANK_RE.match(qualifiers[-1]):
        bank_code = qualifiers[-1].upper()
        qualifiers = qualifiers[:-1]
    if qualifiers and not _is_payee_continuation(qualifiers):
        # Parsed (payee, ref, note are all still found) but a layout we haven't
        # seen: flagged so ingest can report it.
        bank_code = None
        shape = f"{head}/name/?/ref/note"
    else:
        if qualifiers:
            counterparty = _collapse("/".join([tokens[1], *qualifiers]))
        shape = f"{head}/name/bank/ref/note" if bank_code else f"{head}/name/ref/note"

    return ParsedDescription(
        rail=rail, shape=shape, counterparty=counterparty, bank_code=bank_code, ref=ref,
        vpa=vpa, note_raw=note_raw, note=_clean_note(note_raw, noise_keywords, vpa, ref),
        value_date=value_date,
    )


def _letters(text: str) -> str:
    return re.sub(r"[^a-z0-9]", "", text.lower())


def _other_order(
    text: str, noise_keywords: Iterable[str], value_date: str | None
) -> ParsedDescription | None:
    """The line read in another bank's order, or None when it is in none of them."""

    def upi(shape: str, name: str, bank: str | None, ref: str, vpa: str | None, note: str) -> ParsedDescription:
        handle = re.sub(r"\s", "", vpa or "")
        handle_or_none = handle if _VPA_RE.match(handle) else None
        note_raw = _collapse(note) or None
        return ParsedDescription(
            rail="upi", shape=shape, counterparty=_collapse(name) or None,
            bank_code=bank.upper() if bank else None, ref=ref, vpa=handle_or_none, note_raw=note_raw,
            note=_clean_note(note_raw, noise_keywords, handle_or_none, ref), value_date=value_date,
        )

    dashed = _DASHED_RE.match(text)
    if dashed:
        return upi(SHAPE_DASHED, dashed["name"], dashed["bank"], dashed["ref"], dashed["vpa"], dashed["note"] or "")

    flagged = _FLAGGED_RE.match(text)
    if flagged:
        ref, *rest = [t.strip() for t in flagged["rest"].split("/")]
        if _RRN_RE.match(re.sub(r"\s", "", ref)) and rest and rest[0]:
            vpa = next((t for t in rest[1:] if "@" in t), None)
            bank = next((t for t in rest[1:] if _BANK_RE.match(t) and t.upper() not in ("PAID", "NONE")), None)
            note = "/".join(t for t in rest[1:] if t and t not in (vpa, bank))
            return upi(SHAPE_FLAGGED, rest[0], bank, re.sub(r"\s", "", ref), vpa, note)

    named = _NAME_VPA_RE.match(text)
    if named:
        name, vpa, *rest = [t.strip() for t in named["rest"].split("/")]
        refs = [i for i, t in enumerate(rest) if _RRN_RE.match(re.sub(r"\s", "", t))]
        # A note and the payee's bank stand between the VPA and the reference.
        if refs and refs[-1] >= 2:
            at = refs[-1]
            # The name after UPI/ is cut to about ten letters, which would make one
            # payee of every "RAHUL KUMA"; the whole one is printed in front.
            lead = _collapse(named["lead"])
            whole = lead if _letters(name) and _letters(lead).startswith(_letters(name)) else name
            return upi(SHAPE_NAME_VPA, whole, None, re.sub(r"\s", "", rest[at]), vpa, "/".join(rest[:at - 1]))
    return None


def _is_payee_continuation(tokens: list[str]) -> bool:
    """Whether the tokens read as the rest of a payee name that contained '/'.

    Rejects anything that looks like a structural field (a VPA, a bank code, a
    number), so a genuinely new layout is still reported rather than absorbed.
    """
    return all(
        not _VPA_RE.match(t) and not _STRICT_BANK_RE.match(t) and not any(c.isdigit() for c in t)
        for t in tokens
    )


def _clean_note(
    note_raw: str | None, noise_keywords: Iterable[str], vpa: str | None, ref: str | None
) -> str | None:
    if not note_raw:
        return None
    noise = {k.upper() for k in noise_keywords}
    if note_raw.upper() in noise or note_raw == vpa or note_raw == ref:
        return None
    return note_raw


KNOWN_SHAPES = frozenset({
    "upi/name/ref/note", "upi/name/bank/ref/note",
    "rev-upi/name/ref/note", "rev-upi/name/bank/ref/note",
    SHAPE_NAME_VPA, SHAPE_FLAGGED, SHAPE_DASHED,
})


def is_known_shape(parsed: ParsedDescription) -> bool:
    """Whether a UPI description matched a layout the grammar fully understands."""
    return parsed.shape in KNOWN_SHAPES


# Non-UPI rails by the first word of the line, as the user would name them.
_OTHER_CHANNELS = {
    "NEFT": "NEFT", "IMPS": "IMPS", "RTGS": "RTGS", "POS": "Card", "ATM": "ATM",
}


def channel_of(raw: str | None) -> str | None:
    """How the money moved, in the user's words, when the line says so.

    UPI and its reversals come from the parser; other rails are named by the
    first word of the line (NEFT, IMPS, RTGS, ATM, and POS as a card payment).
    None when the line gives no sign of the channel.
    """
    parsed = parse_description(raw)
    if parsed.rail == "upi":
        return "UPI"
    if parsed.rail == "upi_reversal":
        return "UPI reversal"
    words = (raw or "").replace("/", " ").split(None, 1)
    return _OTHER_CHANNELS.get(words[0].upper()) if words else None


def without_channel(raw: str) -> str:
    """The line without its leading channel word ("POS/", "NEFT/", "UPI/"), for
    a row that already says the channel next to it. A line with nothing after
    the first word, or whose first word is no channel, is returned whole."""
    head, sep, rest = raw.partition("/")
    known = head.strip().upper() in _OTHER_CHANNELS or head.strip().upper() in _RAIL_HEADS
    return rest.strip() if sep and known and rest.strip() else raw
