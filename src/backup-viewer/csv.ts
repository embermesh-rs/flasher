// CSV (RFC 4180) for the files the viewer offers.

export type Cell = string | number | boolean;

/** A leading character a spreadsheet would read as a formula. */
const FORMULA = /^[=+\-@\t\r]/;
/**
 * The same inside the text, where a spreadsheet may start another cell. In many languages Excel
 * splits at semicolons, others split at tabs, and a quoted field that is not the first of its row is
 * then split as well, at its line breaks too.
 */
const INNER_FORMULA = /([;\t\r\n][ "]*)(?=[=+\-@])/g;

/**
 * One field. Text that starts with `=`, `+`, `-`, `@`, a tab or a carriage return gets a leading
 * `'`, so a message from the mesh cannot run as a formula when the file is opened in a
 * spreadsheet, and so does a `=`, `+`, `-` or `@` after a semicolon, a tab or a line break. Numbers and booleans are written as they are. Quotes, commas and line breaks
 * put the field in quotes, and a quote inside is doubled.
 */
export function csvField(cell: Cell): string {
  if (typeof cell !== "string") return String(cell);
  const inner = cell.replace(INNER_FORMULA, "$1'");
  const text = FORMULA.test(cell) ? `'${inner}` : inner;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function csvRow(cells: readonly Cell[]): string {
  return cells.map(csvField).join(",");
}

/** A header and rows, CRLF line ends, with a UTF-8 byte order mark so Excel reads the text right. */
export function csvText(header: readonly string[], rows: readonly (readonly Cell[])[]): string {
  return "﻿" + [csvRow(header), ...rows.map(csvRow)].join("\r\n") + "\r\n";
}
