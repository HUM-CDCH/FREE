import assert from "node:assert/strict";
import { test } from "node:test";
import { serializeCsv } from "./csv.js";

test("quotes delimiters, quotation marks, and line breaks", () => {
  assert.equal(
    serializeCsv({ columns: ["a", "b", "c"], rows: [{ a: "comma,value", b: 'say "hi"', c: "two\nlines" }] }),
    'a,b,c\r\n"comma,value","say ""hi""","two\nlines"',
  );
});

test("protects each formula prefix including NFKC and leading whitespace/control variants while keeping primitives native", () => {
  assert.equal(
    serializeCsv(
      { columns: ["equals", "plus", "minus", "at", "spaced", "fullwidth", "zwsp", "plain", "number", "flag", "nothing"], rows: [{
        equals: "=1+1",
        plus: "+1",
        minus: "-1",
        at: "@SUM(A1)",
        spaced: "  =1",
        fullwidth: "\uFF1D1+1",
        zwsp: "\u200B+1",
        plain: "Hello =1",
        number: -1,
        flag: false,
        nothing: null,
      }] },
    ),
    "equals,plus,minus,at,spaced,fullwidth,zwsp,plain,number,flag,nothing\r\n'=1+1,'+1,'-1,'@SUM(A1),'  =1,'\uFF1D1+1,'\u200B+1,Hello =1,-1,false,",
  );
});

test("writes an empty cell where a record has no value for a column", () => {
  assert.equal(
    serializeCsv({ columns: ["a", "b"], rows: [{ a: 1 }, { b: 2 }] }),
    "a,b\r\n1,\r\n,2",
  );
});
