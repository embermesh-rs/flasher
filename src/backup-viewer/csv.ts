// CSV (RFC 4180) for the files the viewer offers.

export type Cell = string | number | boolean;

/** A leading character a spreadsheet would read as a formula. */
const FORMULA = /^[=+\-@\t\r]/;

/**
 * One field. Text that starts with `=`, `+`, `-`, `@`, a tab or a carriage return gets a leading
 * `'`, so a message from the mesh cannot run as a formula when the file is opened in a
 * spreadsheet. Numbers and booleans are written as they are. Quotes, commas and line breaks
 * put the field in quotes, and a quote inside is doubled.
 */
export function csvField(cell: Cell): string {
  if (typeof cell !== "string") return String(cell);
  const text = FORMULA.test(cell) ? `'${cell}` : cell;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function csvRow(cells: readonly Cell[]): string {
  return cells.map(csvField).join(",");
}

/** A header and rows, CRLF line ends, with a UTF-8 byte order mark so Excel reads the text right. */
export function csvText(header: readonly string[], rows: readonly (readonly Cell[])[]): string {
  return "﻿" + [csvRow(header), ...rows.map(csvRow)].join("\r\n") + "\r\n";
}
