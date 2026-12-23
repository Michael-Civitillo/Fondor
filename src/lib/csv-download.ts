/**
 * Writing what is on the page to a CSV file, the same way everywhere.
 *
 * Three things every export needs:
 *  - a mark at the start that says the file is UTF-8. Without it Excel takes
 *    it for the computer's old code page, and "Zoë" opens as "ZoÃ«";
 *  - no cell a spreadsheet would run as a formula. File names, app names and
 *    addresses are text somebody else chose, and `=HYPERLINK(...)` must not
 *    become live because an administrator opened a report;
 *  - no single string holding the whole file: the longest one a browser can
 *    make is about 500 MB, and a big tenant's report gets there.
 */

export type CsvRow = readonly (string | number | null | undefined)[];

const UTF8_MARK = "\uFEFF";
const ROWS_PER_PIECE = 5_000;

function cell(value: string | number | null | undefined): string {
  let v = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r\n]/.test(v)) v = `'${v}`;
  return `"${v.replace(/"/g, '""')}"`;
}

/** The file's text in pieces: put together, they are the file. */
export function csvPieces(rows: Iterable<CsvRow>): string[] {
  const pieces: string[] = [];
  let lines: string[] = [];
  const close = () => {
    pieces.push(`${pieces.length === 0 ? UTF8_MARK : "\n"}${lines.join("\n")}`);
    lines = [];
  };
  for (const row of rows) {
    lines.push(row.map(cell).join(","));
    if (lines.length === ROWS_PER_PIECE) close();
  }
  if (lines.length > 0 || pieces.length === 0) close();
  return pieces;
}

/** Hand the rows to the browser as a file. */
export function downloadCsv(filename: string, rows: Iterable<CsvRow>) {
  const url = URL.createObjectURL(
    new Blob(csvPieces(rows), { type: "text/csv;charset=utf-8" })
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // Released later, not straight after click(): some browsers start reading
  // the blob only after the click handler returns.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
