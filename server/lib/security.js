// Safe file downloads. (Security headers for every response come from the Integrata server kit — see index.js.)

// Shown in the browser: documents and pictures that cannot run code. Anything else is downloaded.
const INLINE = /^(application\/pdf|image\/(png|jpe?g|gif|webp)|text\/plain)$/i;

/** Send a stored file (attachment, job document) without letting it run inside Quayly. */
export function sendStoredFile(res, { filename, content_type, data }) {
  const type = String(content_type || 'application/octet-stream').split(';')[0].trim().toLowerCase();
  const inline = INLINE.test(type);
  const name = String(filename || 'file').replace(/[\r\n"\\]/g, '').slice(0, 200);
  res.setHeader('Content-Type', inline ? type : 'application/octet-stream');
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${name.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`);
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; plugin-types application/pdf");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.send(data);
}
