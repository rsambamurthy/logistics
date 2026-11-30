// Runs in a worker thread (see sheets.js). A file, not inline code: an inline (eval) worker inherits the
// parent's flags (e.g. --input-type=module in scripts) and is then parsed as ESM, where require() does not exist.
const { parentPort, workerData } = require('node:worker_threads');
const { buf, mode, sheet, xlsxPath } = workerData;
const XLSX = require(xlsxPath);
const wb = XLSX.read(Buffer.from(buf), { type: 'buffer', cellDates: mode !== 'csv' });
if (mode === 'csv') {
  parentPort.postMessage(wb.SheetNames.map((n) => ({ name: n, csv: XLSX.utils.sheet_to_csv(wb.Sheets[n], { blankrows: false }) })));
} else if (mode === 'all') {
  const out = {};
  for (const n of wb.SheetNames) out[n] = XLSX.utils.sheet_to_json(wb.Sheets[n], { defval: '' }).map((r) => JSON.parse(JSON.stringify(r)));
  parentPort.postMessage(out);
} else {
  const ws = (sheet && wb.Sheets[sheet]) || wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(ws, { defval: '' }).map((r) => JSON.parse(JSON.stringify(r)));
  parentPort.postMessage(rows);
}
