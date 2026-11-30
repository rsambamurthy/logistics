import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { docxText } from '../lib/docx.js';
import { blocksFor, blocksForRaw } from '../services/extract.js';

// Minimal zip writer (deflate) for building test .docx files.
function zip(files) {
  const locals = []; const centrals = []; let off = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text); const comp = deflateRawSync(data); const nb = Buffer.from(name);
    const l = Buffer.alloc(30); l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(8, 8); l.writeUInt32LE(comp.length, 18); l.writeUInt32LE(data.length, 22); l.writeUInt16LE(nb.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(8, 10); c.writeUInt32LE(comp.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(nb.length, 28); c.writeUInt32LE(off, 42);
    locals.push(l, nb, comp); centrals.push(c, nb); off += 30 + nb.length + comp.length;
  }
  const cd = Buffer.concat(centrals); const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(centrals.length / 2, 8); e.writeUInt16LE(centrals.length / 2, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, e]);
}
const DOC = '<w:document><w:body><w:p><w:r><w:t>Enquiry: 2 x 40HC Chennai to Hong Kong</w:t></w:r></w:p>'
  + '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Weight</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>18,500 kg &amp; 54 cbm</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>';

test('reads the text of a Word file, including tables and entities', () => {
  const t = docxText(zip({ '[Content_Types].xml': '<Types/>', 'word/document.xml': DOC }));
  assert.match(t, /2 x 40HC Chennai to Hong Kong/);
  assert.match(t, /Weight/);
  assert.match(t, /18,500 kg & 54 cbm/);
});

test('a file that is not a zip is reported, not thrown', async () => {
  const [b] = await blocksFor([{ filename: 'x.docx', content_type: '', data: Buffer.from('hello') }]);
  assert.match(b.text, /could not read Word file/);
});

test('upload / mail-parser shapes give the same blocks', async () => {
  const buf = zip({ 'word/document.xml': DOC });
  const up = await blocksForRaw([{ originalname: 'enq.docx', mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: buf }]);
  const mail = await blocksForRaw([{ filename: 'enq.docx', contentType: 'application/octet-stream', content: buf }]);
  assert.deepEqual(up, mail);
  assert.match(up[0].text, /^Attachment: enq.docx\n/);
});

test('old .doc files get a clear message', async () => {
  const [b] = await blocksFor([{ filename: 'old.doc', content_type: 'application/msword', data: Buffer.from('x') }]);
  assert.match(b.text, /old Word format/);
});

test('Excel attachments are read, every sheet (regression: worker failed under ESM)', async () => {
  const { writeWorkbook } = await import('@integrata/server-kit');
  const buf = await writeWorkbook([
    { name: '40 FT OT 1', rows: [['PACKING LIST'], ['Description', 'Gross weight in kgs'], ['Quench tank', 2800]] },
    { name: '40 FT HC 1', rows: [['Description', 'Gross weight in kgs'], ['Wash tank', 3000]] },
  ]);
  const [b] = await blocksFor([{ filename: 'pl.xlsx', content_type: 'application/octet-stream', data: buf }]);
  assert.doesNotMatch(b.text, /could not read/);
  assert.match(b.text, /Sheet: 40 FT OT 1[\s\S]*Quench tank,2800/);
  assert.match(b.text, /Sheet: 40 FT HC 1[\s\S]*Wash tank,3000/);
});

test('old Excel (.xls) attachments are converted and read', async (t) => {
  const { writeWorkbook, convert, officeAvailable } = await import('@integrata/server-kit');
  if (!officeAvailable()) return t.skip('LibreOffice not installed here (it is in the Docker image)');
  const xlsx = await writeWorkbook([{ name: 'Rates', rows: [['Port', 'Rate USD'], ['Nhava Sheva', 1450]] }]);
  const xls = await convert(xlsx, 'xlsx', 'xls');
  assert.ok(xls && xls.subarray(0, 4).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0])), 'made a real .xls');
  const [b] = await blocksFor([{ filename: 'rates.xls', content_type: 'application/vnd.ms-excel', data: xls }]);
  assert.match(b.text, /Nhava Sheva,1450/);
});
