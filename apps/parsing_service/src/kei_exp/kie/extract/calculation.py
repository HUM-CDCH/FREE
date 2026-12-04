"""Article arithmetic over two independently selected, exact numeric source spans."""
from __future__ import annotations

import operator
import re
from fractions import Fraction

from kei_exp.kie.extract.locate import _after, _before, _bounded, _whole_number
from kei_exp.kie.extract.source_tools import boundary, span


OPERATIONS = {"sum": operator.add, "difference": operator.sub, "product": operator.mul, "ratio": operator.truediv}
OPERAND = {"type": "object", "additionalProperties": False, "required": ["source", "quote", "number"],
           "properties": {"source": {"type": "integer"}, "quote": {"type": "string"}, "number": {"type": "string"}}}
INSTRUCTION = """For a field with a declared calculation, replace the numeric answer with left and right operand selections and sources.
Each operand gives the integer source block ID, an exact unique quote from that block and the whole printed
number within that quote. Select two distinct locations whose context identifies the quantities and order asked for.
Check their subject, periods, scales and units. Two copies of the same observation are not two operands.
Use plain ungrouped signed integers or decimals. Do not infer operands, count mentions, round or convert units.
Difference means left minus right; ratio means left divided by right. Return null if either operand is uncertain."""


def scaled_or_parenthesized(text: str, start: int, end: int) -> bool:
    """A percent unit or an enclosing pair of parentheses can change the magnitude's interpretation."""
    before, after = _before(text, start), _after(text, end)
    return after >= 0 and (text[after] in "%‰" or (before >= 0 and text[before] == "(" and text[after] == ")"))


def operand_value(text: str, start: int, end: int, *, allow_grouped=False) -> Fraction:
    """Read an unscaled, unambiguous whole number at its canonical passage or cell offsets."""
    number = text[start:end]
    if not number or len(number) > 64:
        raise ValueError("expected a whole decimal operand")
    if allow_grouped:
        from kei_exp.kie.extract.grounding import parse_number_readings
        readings, unique = parse_number_readings(number)
        if not unique:
            raise ValueError("ambiguous decimal or invalid grouped operand")
        value = Fraction(next(iter(readings)))
    else:
        if not re.fullmatch(r"[+\-−]?[0-9]+(?:[.,][0-9]+)?", number):
            raise ValueError("expected an ungrouped decimal operand")
        if re.fullmatch(r"[+\-−]?[0-9]{1,3}[.,][0-9]{3}", number):
            raise ValueError("ambiguous decimal or thousands separator")
        value = Fraction(number.replace("−", "-").replace(",", "."))
    if not _bounded(text, start, end) or not _whole_number(text, start, end, number[0] in "+-−"):
        raise ValueError("operand is part of another number")
    if scaled_or_parenthesized(text, start, end):
        raise ValueError("ambiguous sign or scaled operand")
    return value


def select(reply, ids, tools):
    """Match both operands against canonical text, including boundaries outside each submitted quote."""
    operands, quotes = [], []
    for side in ("left", "right"):
        part = reply.get(side)
        if not isinstance(part, dict) or type(part.get("source")) is not int or part["source"] not in ids:
            raise ValueError("operand source was not offered")
        number, quote = part.get("number"), part.get("quote")
        if not isinstance(number, str) or not number:
            raise ValueError("expected an ungrouped decimal operand")
        if not isinstance(quote, str) or not quote:
            raise ValueError("operand needs a printed quote")
        passage = tools.passages[part["source"] - 1]
        offset = boundary(passage.text, quote, None, 0)
        start = offset + boundary(quote, number, None, 0)
        end = start + len(number)
        quotes.append(" ".join(quote.casefold().split()))
        location = span(passage.id, start, end)
        operands.append((location, operand_value(passage.text, start, end)))
    if operands[0][0] == operands[1][0]:
        raise ValueError("the operands repeat the same printing")
    if operands[0][1] == operands[1][1] and quotes[0] == quotes[1]:
        raise ValueError("equal operands require distinct printed descriptions")
    return operands


def evaluate(operation, operands, kind):
    left, right = (value for _, value in operands)
    if operation == "ratio" and right == 0:
        raise ValueError("division by zero")
    exact = OPERATIONS[operation](left, right)
    if exact.denominator == 1 and abs(exact) <= 2**53 - 1:
        return int(exact)
    if kind == "number" and exact.denominator != 1:
        value = float(exact)
        if Fraction(str(value)) == exact:
            return value
    raise ValueError("result cannot be represented exactly by the requested JSON field")
