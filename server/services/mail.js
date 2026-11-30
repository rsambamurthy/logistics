// Mailbox access: sending via SMTP and receiving via IMAP, per configurable mailbox.
import { liveSideEffects } from '../lib/runtime.js';
import nodemailer from 'nodemailer';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { q, one } from '../db.js';
import { decrypt } from '../lib/crypto.js';
import { ingestInbound } from './replies.js';
import { log } from '../lib/log.js';

export async function getMailbox(id) {
  const mb = id ? await one('SELECT * FROM mailboxes WHERE id=$1', [id]) : await one('SELECT * FROM mailboxes WHERE active ORDER BY is_default DESC, id LIMIT 1');
  if (!mb) return null;
  return { ...mb, smtp_pass: decrypt(mb.smtp_pass_enc), imap_pass: decrypt(mb.imap_pass_enc) };
}

export const canSend = (mb) => !!(mb && mb.smtp_host && mb.smtp_user && mb.smtp_pass);
export const canReceive = (mb) => !!(mb && mb.imap_host && mb.imap_user && mb.imap_pass);

function transport(mb) {
  return nodemailer.createTransport({
    host: mb.smtp_host,
    port: Number(mb.smtp_port || 587),
    secure: !!mb.smtp_secure,
    auth: { user: mb.smtp_user, pass: mb.smtp_pass },
    connectionTimeout: 20000,
  });
}

export async function testSmtp(mb) {
  await transport(mb).verify();
  return true;
}

/**
 * ImapFlow reports server rejections as a bare "Command failed"; the server's own
 * reason is in responseText / serverResponseCode. Build a message that says what the
 * mail server actually objected to. Used by the connection test and the poller.
 */
export function imapErrorMessage(e) {
  if (!e) return 'Unknown IMAP error';
  const parts = [];
  if (e.authenticationFailed) parts.push('Login rejected by the mail server (check username, password / app password, and that IMAP access is enabled)');
  const server = [e.serverResponseCode && `[${e.serverResponseCode}]`, e.responseText].filter(Boolean).join(' ');
  if (server) parts.push(`Server said: ${server}`);
  if (!parts.length || (e.message && e.message !== 'Command failed')) parts.unshift(e.message || String(e));
  return parts.join(' — ');
}

export async function testImap(mb) {
  const client = imapClient(mb);
  try {
    await client.connect();
    const status = await client.status(mb.imap_folder || 'INBOX', { messages: true, uidNext: true });
    await client.logout();
    return status;
  } catch (e) {
    try { client.close(); } catch {}
    throw new Error(imapErrorMessage(e));
  }
}

/**
 * Send and log an email. Returns the stored email row.
 * meta: { kind, rfq_id, invite_id }
 */
export async function sendMail(mb, msg, meta = {}) {
  if (!canSend(mb)) throw new Error(`Mailbox "${mb?.label || 'none'}" has no SMTP settings. Configure it in Settings → Mailboxes.`);
  const cc = [msg.cc, meta.kind && meta.kind !== 'customer_quote' ? mb.cc : null].filter(Boolean).join(', ') || undefined;
  // test copies record the email but never send it
  const info = !liveSideEffects() ? { messageId: `<test-${Date.now()}-${Math.random().toString(36).slice(2)}@quayly.test>` } : await transport(mb).sendMail({
    from: { name: mb.from_name, address: mb.from_email },
    replyTo: mb.reply_to || undefined,
    to: msg.to,
    cc,
    bcc: mb.bcc || undefined,
    subject: msg.subject,
    text: msg.text,
    html: msg.html,
    inReplyTo: msg.inReplyTo,
    references: msg.references,
    attachments: msg.attachments,
  });
  return one(
    `INSERT INTO emails(direction,kind,mailbox_id,rfq_id,invite_id,message_id,in_reply_to,from_addr,to_addr,cc_addr,subject,body_text,body_html)
     VALUES('out',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
    [meta.kind || null, mb.id, meta.rfq_id || null, meta.invite_id || null, info.messageId, msg.inReplyTo || null, mb.from_email, msg.to, cc || null, msg.subject, msg.text, msg.html]
  );
}

function imapClient(mb) {
  const client = new ImapFlow({
    host: mb.imap_host,
    port: Number(mb.imap_port || 993),
    secure: mb.imap_secure !== false,
    auth: { user: mb.imap_user, pass: mb.imap_pass },
    logger: false,
    socketTimeout: 60000,
  });
  // Without a listener, a socket error emitted outside an awaited call crashes the process.
  client.on('error', (e) => log.error(`mailbox ${mb.label || mb.id} IMAP connection error:`, imapErrorMessage(e)));
  return client;
}

let polling = false;

/** One log line per incoming email: who, what, and what Quayly did with it. */
function inboundSummary(parsed, email, mb) {
  const from = parsed.from?.value?.[0]?.address || '?';
  const atts = (parsed.attachments || []).length;
  const head = `from ${from} "${String(parsed.subject || '').slice(0, 80)}"${atts ? ` (${atts} attachment${atts > 1 ? 's' : ''})` : ''}`;
  if (!email) return `${head} → skipped (${from.toLowerCase() === String(mb.from_email).toLowerCase() ? 'sent from the mailbox itself' : 'already read'})`;
  const where = email.kind === 'enquiry' ? `new enquiry${email.rfq_id ? ' → RFQ created' : ' → RFQ not created (see Unmatched mail)'}`
    : email.invite_id ? 'agent reply' : email.job_id ? 'job / booking mail' : email.kind || (email.rfq_id ? 'linked to RFQ' : 'unmatched');
  return `${head} → ${where}${email.classified ? ` (AI: ${email.classified})` : ''}`;
}

/** Fetch new messages from one mailbox and hand them to the reply pipeline. */
export async function pollMailbox(mb) {
  const client = imapClient(mb);
  let count = 0;
  try {
    await client.connect();
    const lock = await client.getMailboxLock(mb.imap_folder || 'INBOX');
    try {
      let lastUid = Number(mb.last_uid || 0);
      let uids;
      if (!lastUid) {
        // first run: only look back 3 days, then remember the position
        uids = await client.search({ since: new Date(Date.now() - 3 * 864e5) }, { uid: true });
      } else {
        uids = await client.search({ uid: `${lastUid + 1}:*` }, { uid: true });
      }
      uids = (uids || []).filter((u) => u > lastUid).sort((a, b) => a - b);
      for (const uid of uids) {
        const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
        if (msg?.source) {
          const parsed = await simpleParser(msg.source);
          try {
            const email = await ingestInbound(mb, parsed);
            count++;
            log.info(`mailbox ${mb.label || mb.id}: ${inboundSummary(parsed, email, mb)}`);
          } catch (e) {
            log.error('ingest failed', uid, e.message);
          }
        }
        lastUid = uid;
        await q('UPDATE mailboxes SET last_uid=$1 WHERE id=$2', [lastUid, mb.id]);
      }
    } finally {
      lock.release();
    }
    await client.logout();
    await q('UPDATE mailboxes SET last_poll_at=now(), last_poll_error=NULL WHERE id=$1', [mb.id]);
  } catch (e) {
    const msg = imapErrorMessage(e);
    await q('UPDATE mailboxes SET last_poll_at=now(), last_poll_error=$1 WHERE id=$2', [msg.slice(0, 500), mb.id]);
    try { await client.logout(); } catch { try { client.close(); } catch {} }
    throw new Error(msg);
  }
  return count;
}

export async function pollAll() {
  if (polling) return;
  polling = true;
  try {
    const rows = await q('SELECT id FROM mailboxes WHERE active');
    for (const r of rows) {
      const mb = await getMailbox(r.id);
      if (!canReceive(mb)) continue;
      try {
        const n = await pollMailbox(mb);
        if (n) log.info(`mailbox ${mb.label}: ${n} new message(s)`);
      } catch (e) {
        log.error(`mailbox ${mb.label} poll error:`, e.message);
      }
    }
  } finally {
    polling = false;
  }
}
