"""Locating a quoted value in a block's own text: normalised matching, raw code-point spans back (design §2).

A block's text is its primary spans in order, joined by separators that belong to no segment. Matching is done on a
normalised view (NFKC, case folded, whitespace collapsed, soft hyphens dropped, a line-end hyphen joined) that keeps
a map to raw offsets, so every match comes back as spans of canonical segment text and never covers a separator.
"""
import json
from pathlib import Path

import pytest

from kei_exp.kie.blocks import Span
from kei_exp.kie.extract.locate import BlockText, _bounded, forms, locate, nearly, printed

TEXT = "9. Großenhain. Fdpl. Mühle. Mbl. 2457 (4335). FA: G. Groß-\nsteingrab mit ﬂacher Schale."
SECOND = "Mus. Halle 12. Mbl. 2457 steht auch hier."


def block() -> BlockText:
    return BlockText.of([("p1_s1", TEXT, Span(segment_id="p1_s1", start=0, end=len(TEXT))),
                         ("p1_s2", SECOND, Span(segment_id="p1_s2", start=0, end=len(SECOND)))])


def raw(spans: list[Span]) -> str:
    texts = {"p1_s1": TEXT, "p1_s2": SECOND}
    return "|".join(texts[span.segment_id][span.start:span.end] for span in spans)


def test_an_exact_quote_is_one_span_of_raw_text():
    (found,) = locate(block(), "Großenhain")
    assert raw(found) == "Großenhain" and found[0].start == 3


def test_sharp_s_and_case_match_through_the_normalised_view():
    (found,) = locate(block(), "GROSSENHAIN")
    assert raw(found) == "Großenhain"


def test_a_combining_diaeresis_matches_a_precomposed_quote_and_keeps_both_raw_code_points():
    (found,) = locate(block(), "Mühle")
    assert raw(found) == "Mühle" and found[0].end - found[0].start == 6


def test_a_ligature_matches_its_letters():
    (found,) = locate(block(), "flacher")
    assert raw(found) == "ﬂacher"


def test_a_line_end_hyphen_is_joined_and_the_span_covers_the_raw_break():
    (found,) = locate(block(), "Großsteingrab")
    assert raw(found) == "Groß-\nsteingrab"


def test_repeated_text_comes_back_as_alternative_locations_never_one_value():
    found = locate(block(), "Mbl. 2457")
    assert [raw(spans) for spans in found] == ["Mbl. 2457", "Mbl. 2457"]
    assert [spans[0].segment_id for spans in found] == ["p1_s1", "p1_s2"]


def test_a_quote_across_the_block_boundary_is_split_at_the_separator():
    (found,) = locate(block(), "Schale. Mus. Halle")
    assert [span.segment_id for span in found] == ["p1_s1", "p1_s2"]
    assert raw(found) == "Schale.|Mus. Halle"


def test_text_the_block_does_not_hold_is_not_found():
    assert locate(block(), "Stockhof") == []
    assert locate(block(), "   ") == []


def found(value, text: str) -> list[str]:
    """Where a typed value is printed in `text`, as the extraction checks it."""
    view = BlockText.of([("p1_s9", text, Span(segment_id="p1_s9", start=0, end=len(text)))])
    numeric = isinstance(value, (int, float)) and not isinstance(value, bool)
    return [text[spans[0].start:spans[-1].end] for form in forms(value) for spans in locate(view, form, numeric=numeric)]


def test_a_value_is_found_as_its_type_prints_it_and_only_as_a_whole():
    assert found("Großenhain", "Großenhain. Fdpl.") == ["Großenhain"]
    assert found(2457, "Mbl. 2457 (4335)") == ["2457"] and found(245, "Mbl. 2457 (4335)") == []
    assert found(0.6, "Wdg. 0,6") == ["0,6"] and found(1827.0, "1827 (3436)") == ["1827"]
    assert found(1.234567, "Tiefe 1.23457") == [] and found(1.23457, "Tiefe 1.23457") == ["1.23457"]
    assert found(245, "Mbl. 245.7") == [] and found(7, "Mbl. 245.7") == [] and found(245.7, "Mbl. 245,7") == ["245,7"]
    assert found(2, "Mbl. -2") == [] and found(-2, "Mbl. -2") == ["-2"] and found(1828, "Mbl. 1827-1828") == ["1828"]
    # A sign may stand apart from its number; a hyphen after a number is a range, spaced or not.
    assert found(2, "Mbl. - 2") == [] and found(2, "Mbl. \u2212 2") == [] and found(2458, "Mbl. 2457 - 2458") == ["2458"]
    # A number after a bare decimal separator is a fraction; after an abbreviation's period it is a number.
    assert found(2, "Mbl. -.2") == [] and found(2, "Tiefe .2") == [] and found(2, "Nr.2") == ["2"]
    assert found(2, "Mbl. (.2)") == [] and found(2, "[.2]") == []
    # Text extraction may space a number's separator (`0 . 02`): its parts are not printings. A comma with a space after
    # it only lists numbers; after a word, a spaced period is still an abbreviation's.
    assert found(2, "± 0 . 02 and") == [] and found(2, "0 .02") == [] and found(2, "0. 02") == []
    assert found(1, "a = 1 . 20 ×") == [] and found(20, "a = 1 . 20 ×") == [] and found(18, "18 , 20") == []
    assert found(5, "v1 . 5") == [] and found(20, "18, 20 and 22") == ["20"] and found(2, "Nr . 2") == ["2"]
    # Only a number before a hyphen or dash makes it a range; after a word it is a sign.
    assert found(2, "OT - 2") == [] and found(2, "OT -2") == [] and found(-2, "OT -2") == ["-2"]
    assert found(2, "Mbl. \u20132") == [] and found(1828, "Mbl. 1827 \u2013 1828") == ["1828"]
    # Exponent-sized values are printed and matched in full, never rounded to six places.
    assert found(0.00001234567, "Tiefe 0.000012") == [] and found(1e-7, "Tiefe 0.") == []
    assert found(0.00001234567, "Tiefe 0.00001234567") == ["0.00001234567"]


@pytest.mark.parametrize("case", json.loads((Path(__file__).parent / "fixtures/boolean-literals.json").read_text()))
def test_boolean_literals_match_studio(case):
    assert bool(found(case["value"], case["text"])) is case["literal"]


@pytest.mark.parametrize("value", [True, False])
def test_boolean_literals(value):
    word = str(value).lower()
    assert found(value, f"Active: {word}") == [word]
    assert found(value, f"Active: {word.upper()}") == [word.upper()]
    assert found(value, f"Active: {not value}") == []
    assert found(value, f"Active: {word}hood") == []
    assert found(value, "Active: yes; inactive: 0") == []


def test_a_narrow_space_after_an_ordinal_leaves_it_whole_and_a_spaced_decimal_keeps_its_fraction():
    assert found(7, "7.\u202fJahrhundert") == ["7"]  # an ordinal's period, then a narrow no-break space
    assert locate(one("error 0 . 02 b"), "02", numeric=True) == []
    assert locate(one("value 0 . 20"), "20", numeric=True) == []


def test_a_slash_between_digits_joins_them():
    assert found(2, "value 1/2 here") == [] and found(1, "value 1/2 here") == [] and found(2, "1\u20442") == []
    assert found(0.6, "Wdg. 0,6/0,7") == [] and found(0.7, "Wdg. 0,6/0,7") == []
    assert found(2, "value 1/ 2 here") == ["2"]  # a spaced slash lists them


def test_a_grouping_space_or_apostrophe_before_three_digits_may_join_them():
    for grouped in ("1 234", "1'234", "1\u2019234", "1\u202f234", "1\u2009234", "1\u00a0234", "1 234.5"):
        assert found(234, f"value {grouped} here") == [] and found(1, f"value {grouped} here") == []
    # Not 3 digits, or not one grouping character: two numbers. A marker before a 3-digit page is refused too.
    assert found(12, "Nr. 12 3456") == ["12"] and found(234, "value 1\t234 here") == ["234"]
    assert found(234, "value 1  234 here") == ["234"] and found(234, "row 1\n234") == ["234"]
    assert found(7, "SD 7 122  (ca.") == [] and found(122, "SD 7 122  (ca.") == []


def test_a_plus_before_a_number_is_its_sign():
    assert found(42, "value +42 here") == [] and found(42, "value + 42 here") == [] and found(42, "3+42") == ["42"]


def test_no_part_of_an_exponent_form_is_a_whole_number():
    for text in ("1.8e1", "1.8E+1", "1.8×10^1", "1.8 x 10^ 1", "1.8 · 10^-1"):
        assert found(1.8, f"sample {text}.") == [] and found(1, f"sample {text}.") == []
    assert found(10, "sample 1.8×10^1.") == [] and found(10, "size 3 × 10 cm") == ["10"]
    assert found(3, "size 3 × 10 cm") == ["3"]


def test_a_combining_mark_belongs_to_the_word_it_follows():
    assert not _bounded("cafe\u0301 noir", 0, 4) and not _bounded("2005\u0338 x", 0, 4)
    assert not _bounded("x\u0301abc", 2, 5) and _bounded("cafe noir", 0, 4)
    assert locate(one("caf\u0065\u0301 noir"), "cafe") == [] and found(2005, "year 2005\u0338 x") == []


def test_a_match_never_takes_part_of_what_one_source_character_expands_to():
    assert found(1, "Mbl. \u00bd") == [] and found("1", "Mbl. \u00bd") == []  # ½ reads as 1⁄2
    assert found(2, "Mbl. \u00bd") == [] and found(1, "Mbl. \u00bc") == []
    assert found("flacher", "mit \ufb02acher Schale") == ["\ufb02acher"]  # a whole expansion is matched


@pytest.mark.parametrize(("text", "value", "place"), [
    ("Photos (roll 1): 8-9, roll 2: 1-2", "roll 1: 8-9, roll 2: 1-2", "roll 1): 8-9, roll 2: 1-2"),
    ("Dose (mg/kg): 5.", "mg/kg: 5", "mg/kg): 5"),
    ("Reference (URL): https://example.org/Case.pdf", "URL: https://example.org/Case.pdf",
     "URL): https://example.org/Case.pdf"),
])
def test_text_is_found_without_its_brackets_only_when_asked(text, value, place):
    assert locate(one(text), value) == []
    (spans,) = locate(one(text), value, unbracketed=True)
    assert "".join(text[span.start:span.end] for span in spans) == place


@pytest.mark.parametrize(("text", "value"), [
    ("Photos (roll 1): 8-9, 11", "roll 1: 8, 9, 11"),        # a list is not a range
    ("Dybde (ca.): 1-5 m", "ca.: 1,5 m"),                    # nor a range a decimal
    ("Niveau (DNN): -5 m", "DNN: 5 m"),                      # a sign
    ("V\u00e6gt (g): 1,5", "g: 1.5"),                             # a decimal separator
    ("Areal (m2): 1'234", "m2: 1234"),                       # a grouping apostrophe
    ("Nr. 12(3) fra A", "Nr. 123 fra A"),                    # a bracket inside a number
    ("Forhold (ca.) 1.(5) m", "ca. 1.5 m"),
    ("Ler(kar)sk\u00e5r fra (A) 7", "Lerkarsk\u00e5r fra A 7"),        # or inside a word
    ('Den (s\u00e5kaldte) "lange" h\u00f8j', "s\u00e5kaldte lange h\u00f8j"),    # quotation marks
    ("Photos (roll 1); 8-9", "roll 1: 8-9"),                 # other punctuation
    ("Photos roll 1: 8-9", "(roll 1): 8-9"),                 # brackets the value adds
    ("Photos (roll 1): 8-9", "Photos roll 1: 8-9"),          # a value that starts before the label
    ("Photos (roll 1) : 8-9", "roll 1 : 8-9"), ("Tolerance \u00b15 (mm) max", "Tolerance \u00b15 mm"),  # no colon
    ("Dose [mg/kg]: 5.", "mg/kg: 5"),                        # other brackets
    ("Photos ( roll 1 ) : 8-9", "roll 1 : 8-9"),             # brackets that enclose no parenthetical
    ("Range (a,b)", "Range [a,b]"), ("Name (see [3]): x", "see 3: x"), ("Photos (roll 1)a: 8", "roll 1a: 8"),
    ("Plates [12][34]", "1234"),                             # brackets between two identifiers
    ("Photos (roll 1): 8.5", "roll 1: 8"),                   # a number cut at the edge of the match
    ("Photos (roll 1): 1/2", "roll 1: 1"), ("Photos (ca.) 8.5 m", "5 m"), ("Depth (DNN) -5 m", "5 m"),
    ("Range [1,2)", "Range (1,2]"), ("Range [1,2)", "Range 1,2"), ("Range ]0.5; 2[", "Range 0.5; 2"),  # an interval
    ("Reference (URL): https://example.org/Case.pdf", "URL: https://example.org/case.pdf"),  # a URL's own case
    ("https://example.org/(scan)/A.pdf", "https://example.org/scan/A.pdf"),          # brackets inside a URL
    ("Range [1/2,1)", "Range (1/2,1]"),                      # an interval with a fraction
    ("Plates [12].[34]", "Plates 12.34"),                    # two identifiers, not a decimal
    ("Recorded (ISO date): 2020-05-03", "ISO date: 2020-05"),  # a date cut short
    ("Tolerance \u00b15 (mm)", "5 mm"),                          # a sign left out
    ("Formula (2+3)\u00d74", "Formula 2+(3\u00d74)"),                # grouping that changes the result
    ("The court recorded a (not guilty) verdict", "guilty verdict"),  # half a parenthetical
    ("Verdict (not guilty): confirmed", "guilty: confirmed"),
    ("Power (peak): 5 mW", "Power peak: 5 MW"), ("Power (peak): 5 mW", "peak: 5 MW"),  # another spelling
    ("Tolerance \u00b1 5 (mm)", "5 mm"), ("Limit <5 (mm)", "5 mm"),      # a sign or comparison left out
    ("Permutations (count): 5!", "count: 5"),                # a factorial left out
    ("Formula (x+2) / 4", "Formula x+2 / 4"),                # grouping, with a letter
    ("Filename: (scan).pdf", "Filename: scan.pdf"),          # brackets inside a name
])
def test_ignoring_brackets_loosens_nothing_else(text, value):
    assert locate(one(text), value, unbracketed=True) == []


@pytest.mark.parametrize(("text", "value", "place"), [
    ("see https://doi.org/ 10.1000/j.abc.2009. Next", "https://doi.org/10.1000/j.abc.2009",
     "https://doi.org/ 10.1000/j.abc.2009"),
    ("see http://dx.doi.org/ 10.1000/182, then", "http://dx.doi.org/10.1000/182", "http://dx.doi.org/ 10.1000/182"),
    ("https://doi.org/\n10.1000/j.abc end", "https://doi.org/10.1000/j.abc", "https://doi.org/\n10.1000/j.abc"),
])
def test_a_url_broken_after_a_slash_is_found_joined_only_when_asked(text, value, place):
    assert locate(one(text), value) == []
    (spans,) = locate(one(text), value, unbroken=True)
    assert "".join(text[span.start:span.end] for span in spans) == place


@pytest.mark.parametrize(("text", "value"), [
    ("see https://example.org/ 10.1000/j.abc.2009. Next", "https://example.org/10.1000/j.abc.2009"),  # no DOI resolver
    ("https://example.org/a/ b/c.html end", "https://example.org/a/b/c.html"),
    ("https://doi.org/10.1000/ j.abc end", "https://doi.org/10.1000/j.abc"),         # a break inside the DOI
    ("(http://dx.doi.org/ 10.1000/182).", "http://dx.doi.org/10.1000/182"),          # a link inside brackets
    ("<https://doi.org/ 10.1000/a(b)>", "https://doi.org/10.1000/a(b)"),
    ("https://doi.org/ 10.1000/j.abc.2009", "https://doi.org/10.1000/j.abc.2008"),   # another digit
    ("https://doi.org/ 10.1000/j.abc.2 end", "https://doi.org/10.1000/j.abc"),       # a shorter DOI than printed
    ("see https://doi.org/10.1000/a.pdf end", "https://doi.org/ 10.1000/a.pdf"),     # a space the value adds
    ("https://doi.org/ 10.1000/A.pdf x", "https://doi.org/10.1000/a.pdf"),           # another case
    ("Site: https://example.org/ accessed in May", "https://example.org/accessed"),  # a URL, then a word
    ("Site: https://example.org/ 2020. Next", "https://example.org/2020"),           # then a year
    ("https://example.org/ (accessed 3.5.2020)", "https://example.org/(accessed"),   # then a bracket
    ("https://a.example/ https://b.example/x", "https://a.example/https://b.example/x"),  # then another URL
    ("Speed in km/ h, see p. 1/ 2.5", "km/h"), ("Ratio 1/ 2.5 of it", "1/2.5"),      # a slash outside a URL
    ("https://example.org/10.1000/j.abc. 2009.08", "https://example.org/10.1000/j.abc.2009.08"),  # a break after a dot
    ("https://example.org/ 10.1000/j.abc.2009", "https://example.org/10.1000/j.abc.2008"),        # another digit
    ("https://example.org/ 03/05/2020 Next", "https://example.org/03/05/2020"),      # then a date
    ("https://example.org/ 10.1000/j.abc.2 end", "https://example.org/10.1000/j.abc"),  # a shorter URL than printed
    ("see https://example.org/files/a.pdf end", "https://example.org/ files/a.pdf"),    # a space the value adds
    ("https://doi.org/ 10.1000/A.pdf and https://doi.org/ 10.1000/a.pdf",
     "https://doi.org/10.1000/a.pdf and https://doi.org/10.1000/a.pdf"),             # each URL in its own case
    ("\u22125 \u00b0C at https://example.org/ data/a.csv", "5 \u00b0C at https://example.org/data/a.csv"),  # a sign
    ("\u22125 \u00b0C at https://doi.org/ 10.1000/a.csv", "5 \u00b0C at https://doi.org/10.1000/a.csv"),
    ("<https://doi.org/ 10.1000/a(b)>", "https://doi.org/10.1000/a(b"),              # a bracket the URL opened
    ("git+https://example.org/ files/A.pdf", "https://example.org/files/A.pdf"),     # half a scheme
    ("git+https://doi.org/ 10.1000/A.pdf", "https://doi.org/10.1000/A.pdf"),
    ("Site and date: https://example.org/ 03/May/2020", "https://example.org/03/May/2020"),  # then a date in words
    ("Site and date: https://doi.org/ 03/May/2020", "https://doi.org/03/May/2020"),
    ("1 mW at https://doi.org/ 10.1000/a", "1 MW at https://doi.org/10.1000/a"),     # another spelling
    ("<https://doi.org/ 10.1000/a!>", "https://doi.org/10.1000/a"),                  # a character inside the brackets
    ("https://doi.org/ 10.1000/a! end", "https://doi.org/10.1000/a"),
    ("https://doi.org/ 10.1000/a-\nb end", "https://doi.org/10.1000/ab"),            # a hyphen at a line break
    ("\u00b1 5 \u00b0C at https://doi.org/ 10.1000/a end", "5 \u00b0C at https://doi.org/10.1000/a"),  # a sign, spaced
])
def test_joining_a_broken_url_loosens_nothing_else(text, value):
    assert locate(one(text), value, unbroken=True) == []

# --- nearly verbatim text ---------------------------------------------------------------------------------------------

NOTE = ("The lighthouse keeper logged a calm night with light rain from the west, two cargo ships passing well offshore "
        "and a small sailing boat that anchored in the bay until dawn.")


def one(text: str) -> BlockText:
    return BlockText.of([("p1_s1", text, Span(segment_id="p1_s1", start=0, end=len(text)))])


def test_a_quote_a_few_edits_off_is_found_at_its_one_place():
    view = one(f"Log. {NOTE} End.")
    (found,) = nearly(view, NOTE.replace("small ", ""), 6)
    assert view.text[found[0].start:found[-1].end] == NOTE


def test_two_places_within_the_bound_are_both_returned():
    twin = NOTE.replace("small ", "").replace("dawn", "noon")
    assert len(nearly(one(f"{NOTE} {twin}"), NOTE.replace("small ", ""), 6)) == 2


def test_a_place_inside_a_longer_word_is_not_a_place():
    text = "The reconstructed harbour wall stood on a stone footing laid in the dry summer of that year."
    assert nearly(one(text), "constructed harbour wall stood on a stone footing laid in the dry", 3) == []


def test_text_too_repetitive_to_tell_one_place_from_another_gives_none():
    rows = "\n".join(f"{n}\tTooth, human\tLevel 6\tWell preserved" for n in range(1, 40))
    assert nearly(one(rows), "Tooth, human\tLevel 6\tWell preservd", 3) == []


def test_two_copies_of_a_repetitive_passage_are_never_one_place():
    """Seeds every few characters must not chain one group across both copies, which would fit only one of them."""
    passage = ("unknown " * 100)[:799]
    quote = passage[:400] + "x" + passage[401:]
    assert len(nearly(one(f"{passage} END OF ITEM {passage}"), quote, 15)) != 1


def test_printed_text_joins_a_word_hyphenated_at_a_break_and_drops_soft_hyphens():
    assert printed("Groß-\nsteingrab mit Trag\xadsteinen, Nord-\nSüd") == "Großsteingrab mit Tragsteinen, Nord- Süd"


def test_fragment_gap_blocks_exact_nearly_and_hyphen_join_matches_while_keeping_offsets():
    frag0 = "First fragment ends with Groß-"
    frag1 = "steingrab and Mbl. 2457."
    view = BlockText.of(
        [("p1_s0", frag0, Span(segment_id="p1_s0", start=0, end=len(frag0))),
         ("p4_s0", frag1, Span(segment_id="p4_s0", start=0, end=len(frag1)))],
        breaks=frozenset({1}),
    )
    assert locate(view, "Groß- steingrab") == []
    assert locate(view, "Großsteingrab") == []
    assert nearly(view, "with Groß- steingrab and", 3) == []
    (exact,) = locate(view, "Mbl. 2457")
    assert exact == [Span(segment_id="p4_s0", start=frag1.index("Mbl. 2457"), end=frag1.index("Mbl. 2457") + 9)]
