import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseCsv } from "./bulk-operations";
import { csvPieces } from "./csv-download";

const text = (rows: Parameters<typeof csvPieces>[0]) => csvPieces(rows).join("");

describe("a CSV export", () => {
  it("says it is UTF-8, once, at the very start", () => {
    const file = text([["name"], ["Zoë"]]);
    assert.equal(file, '\uFEFF"name"\n"Zoë"');
    assert.equal(text([]), "\uFEFF");
  });

  it("never holds a cell a spreadsheet would run", () => {
    for (const start of ["=", "+", "-", "@", "\t", "\r", "\n"]) {
      assert.equal(text([[`${start}HYPERLINK("x")`]]), `\uFEFF"'${start}HYPERLINK(""x"")"`);
    }
    assert.equal(text([["a=b", 5, null, undefined, 0]]), '\uFEFF"a=b","5","","","0"');
  });

  it("comes in pieces that join up to the whole, whatever the length", () => {
    for (const n of [4_999, 5_000, 5_001, 10_000, 12_345]) {
      const rows = Array.from({ length: n }, (_, i) => [`row ${i}`, 'say "hi", twice']);
      const pieces = csvPieces(rows);
      assert.equal(pieces.length, Math.ceil(n / 5_000));
      const lines = pieces.join("").slice(1).split("\n");
      assert.equal(lines.length, n);
      assert.equal(lines[n - 1], `"row ${n - 1}","say ""hi"", twice"`);
      assert.equal(lines[4_998], '"row 4998","say ""hi"", twice"');
    }
  });

  it("can be read back by Bulk Operations", () => {
    assert.deepEqual(parseCsv(text([["user", "delegate"], ["a@x.com", "b@x.com"]])), [
      ["user", "delegate"],
      ["a@x.com", "b@x.com"],
    ]);
  });
});
