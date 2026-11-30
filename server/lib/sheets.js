// Reading spreadsheets from outside (agent emails, uploads) with the Integrata server kit (exceljs — the npm `xlsx`
// package with known security issues is no longer used). Old .xls / .ods files are converted to .xlsx with
// LibreOffice first (installed in the Docker image); without it they get a clear "save as .xlsx" message.
import { readWorkbook, rowsAsObjects, sheetsAsCsv as kitSheetsAsCsv } from '@integrata/server-kit';

const asBuffer = (buf) => (Buffer.isBuffer(buf) ? buf : Buffer.from(buf));

/** All sheets as CSV text: [{ name, csv }] */
export const sheetsAsCsv = (buf, filename) => kitSheetsAsCsv(asBuffer(buf), { filename });
/** Rows (objects keyed by the header row) of the named sheet, else the first. Dates come back as ISO strings. */
export async function sheetRows(buf, sheet, filename) {
  const all = await readWorkbook(asBuffer(buf), { filename });
  const s = (sheet && all.find((x) => x.name === sheet)) || all[0];
  return s ? rowsAsObjects(s) : [];
}
/** Every sheet's rows: { [sheetName]: rows }. */
export async function allSheetRows(buf, filename) {
  return Object.fromEntries((await readWorkbook(asBuffer(buf), { filename })).map((s) => [s.name, rowsAsObjects(s)]));
}

// ---------------- reading cell values (shared by every Excel import) ----------------

/** Header "Gross weight (kg)" -> "gross_weight_kg"; trims text values. */
export const normaliseRows = (rows) => rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [String(k).trim().toLowerCase().replace(/\(.*?\)/g, '').trim().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''), typeof v === 'string' ? v.trim() : v])));

/** A date cell (Excel serial, ISO, dd/mm/yyyy or dd-mm-yyyy) as YYYY-MM-DD, else null. */
export const toDate = (v) => {
  if (v === '' || v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}T/.test(String(v))) return String(v).slice(0, 10); // dates from the spreadsheet reader
  if (typeof v === 'number') return new Date(Math.round((v - 25569) * 864e5)).toISOString().slice(0, 10);
  const s = String(v).trim();
  const m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/); // dd/mm/yyyy
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
};

/** A number cell ("1,250.50" allowed), else null. */
export const num = (v) => {
  if (v === '' || v === null || v === undefined) return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/,/g, ''));
  return Number.isNaN(n) ? null : n;
};

/** yes / y / true / 1 / x */
export const yes = (v) => /^(y|yes|true|1|x)$/i.test(String(v ?? '').trim());
