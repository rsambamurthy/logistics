// Turns email attachments into content blocks the AI can read.
import { sheetsAsCsv } from '../lib/sheets.js';
import { docxText } from '../lib/docx.js';

const MAX_TEXT = 60000;

async function sheetToText(buf, filename) {
  const sheets = await sheetsAsCsv(buf, filename);
  return sheets.map((x) => `--- Sheet: ${x.name} ---\n${x.csv}`).join('\n').slice(0, MAX_TEXT);
}

/** Content blocks for several attachments. */
export async function blocksFor(atts) {
  return (await Promise.all((atts || []).map(attachmentBlocks))).flat();
}

/** Same as blocksFor, for attachments straight from the mail parser or an upload ({ filename, contentType|mimetype, content|buffer }). */
export function blocksForRaw(files) {
  return blocksFor((files || []).map((f) => ({ filename: f.filename || f.originalname, content_type: f.contentType || f.mimetype, data: f.content || f.buffer })));
}

/** Returns Anthropic content blocks for one attachment. */
export async function attachmentBlocks(att) {
  const name = att.filename || 'attachment';
  const type = (att.content_type || '').toLowerCase();
  const data = Buffer.isBuffer(att.data) ? att.data : Buffer.from(att.data || []);
  if (!data.length) return [];
  if (type.includes('pdf') || /\.pdf$/i.test(name)) {
    if (data.length > 20 * 1024 * 1024) return [{ type: 'text', text: `[Attachment ${name}: PDF too large to read]` }];
    return [
      { type: 'text', text: `Attachment: ${name}` },
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: data.toString('base64') } },
    ];
  }
  if (/image\/(png|jpe?g|gif|webp)/.test(type) || /\.(png|jpe?g|gif|webp)$/i.test(name)) {
    const media = type.startsWith('image/') ? type.replace('jpg', 'jpeg') : `image/${name.split('.').pop().toLowerCase().replace('jpg', 'jpeg')}`;
    if (data.length > 5 * 1024 * 1024) return [{ type: 'text', text: `[Attachment ${name}: image too large]` }];
    return [{ type: 'text', text: `Attachment: ${name}` }, { type: 'image', source: { type: 'base64', media_type: media, data: data.toString('base64') } }];
  }
  if (/sheet|excel|csv/.test(type) || /\.(xlsx|xls|csv|ods)$/i.test(name)) {
    try {
      return [{ type: 'text', text: `Attachment: ${name}\n${await sheetToText(data, name)}` }];
    } catch (e) {
      return [{ type: 'text', text: `[Attachment ${name}: could not read spreadsheet: ${e.message}]` }];
    }
  }
  if (/wordprocessingml/.test(type) || /\.docx$/i.test(name)) {
    try {
      return [{ type: 'text', text: `Attachment: ${name}\n${docxText(data).slice(0, MAX_TEXT)}` }];
    } catch (e) {
      return [{ type: 'text', text: `[Attachment ${name}: could not read Word file: ${e.message}]` }];
    }
  }
  if (/msword/.test(type) || /\.doc$/i.test(name)) {
    return [{ type: 'text', text: `[Attachment ${name}: old Word format (.doc); ask the sender for .docx or PDF]` }];
  }
  if (type.startsWith('text/') || /\.(txt|html?)$/i.test(name)) {
    return [{ type: 'text', text: `Attachment: ${name}\n${data.toString('utf8').slice(0, MAX_TEXT)}` }];
  }
  return [{ type: 'text', text: `[Attachment ${name} (${type || 'unknown type'}) not readable]` }];
}

export function htmlToText(html = '') {
  return String(html)
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<(br|\/p|\/div|\/tr|\/h\d|\/li)>/gi, '\n')
    .replace(/<\/t[dh]>/gi, '\t')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
