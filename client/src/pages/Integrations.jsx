import { useState } from 'react';
import { api } from '../api.js';
import { useLoad, useAction, Card, Table, Button, Field, Input, Select, Modal, Badge, PageHeader, Loading, fmtDateTime } from '../components/ui.jsx';

/**
 * Administration → Integrations: links from customers' VendorGate (they send purchase orders as signed events, which
 * become Expected shipments) and API keys for the public API (/api/v1). Server: routes/api.js + services/apiAccess.js.
 */
export default function Integrations() {
  const data = useLoad(() => api.get('/integrations'));
  const parties = useLoad(() => api.get('/agents'));
  const [busy, run] = useAction();
  const [shown, setShown] = useState(null); // { title, rows: [[label, value]] } shown once
  const [newLink, setNewLink] = useState(null);
  const [keyName, setKeyName] = useState('');
  const [keyCustomer, setKeyCustomer] = useState('');
  const [reply, setReply] = useState(null); // { link, url, secret }
  if (!data.data) return <Loading />;
  const { keys, links, base } = data.data;
  const customers = (parties.data || []).filter((p) => p.is_customer);
  const address = (l) => `${base}/inbound/vendorgate/${l.url_token}`;

  return (
    <div>
      <PageHeader title="Integrations" sub="Connect customers' systems: purchase orders arrive here as soon as they are issued." />
      <Card title="Customers on VendorGate" actions={<Button onClick={() => setNewLink({ name: '', customer_id: '' })}>+ Connect a customer</Button>}>
        <p className="small muted">When a customer's buyer issues a purchase order in VendorGate, it can reach you straight away under <b>Expected shipments</b> (that menu appears once a customer is connected or an API key exists) — before the supplier's goods are ready. Connect the customer here, then give them the address and secret: they add you under Administration → Integrations → Freight forwarders in their VendorGate. From then on their purchase orders, the supplier's readiness notices and their freight enquiries arrive here.</p>
        <p className="small muted">To answer — quotations, the BL / AWB and your invoice go back into their VendorGate — paste the address and secret their VendorGate shows for you under <b>Replies</b>.</p>
        <Table rows={links} empty="No customers connected yet." columns={[
          { label: 'Name', render: (l) => <>{l.name}<div className="small muted">{customers.find((c) => c.id === l.customer_id)?.company || 'No customer chosen'}</div></> },
          { label: 'Address', render: (l) => <span className="mono small break">{address(l)}</span> },
          { label: 'Last event', render: (l) => (l.last_event_at ? fmtDateTime(l.last_event_at) : 'None yet') },
          { label: 'Replies', render: (l) => <Badge color={l.reply_ready ? 'green' : 'amber'}>{l.reply_ready ? 'set up' : 'not set up'}</Badge> },
          { label: 'Status', render: (l) => <Badge color={l.active ? 'green' : 'gray'}>{l.active ? 'on' : 'off'}</Badge> },
          { label: '', render: (l) => (
            <div className="row gap-sm end wrap">
              <Button small variant="ghost" onClick={() => navigator.clipboard?.writeText(address(l))}>Copy address</Button>
              <Button small variant="ghost" onClick={() => setReply({ link: l, url: l.reply_url || '', secret: '' })}>Replies</Button>
              <Button small variant="ghost" busy={busy === `s${l.id}`} onClick={() => run(`s${l.id}`, async () => { const r = await api.post(`/integrations/links/${l.id}/secret`); setShown({ title: `New signing secret for ${l.name}`, rows: [['Signing secret', r.secret]] }); })}>New secret</Button>
              <Button small variant="ghost" busy={busy === `a${l.id}`} onClick={() => run(`a${l.id}`, async () => { await api.patch(`/integrations/links/${l.id}`, { active: !l.active }); data.reload(); })}>{l.active ? 'Switch off' : 'Switch on'}</Button>
            </div>) },
        ]} />
      </Card>

      <Card title="API keys">
        <p className="small muted">For customers' ERPs or middleware that call Quayly's public API (send <span className="mono">Authorization: Bearer qy_…</span>). Description: <a href={`${base}/openapi.json`} target="_blank" rel="noreferrer">{base}/openapi.json</a></p>
        <p className="small muted">A key <b>for a customer</b> lets a buyer who isn't on VendorGate send freight enquiries, read your quotations, accept one, and follow its bookings and your invoices — it sees that customer's data only. A key without a customer is for your own systems.</p>
        <form className="row gap-sm" onSubmit={(e) => { e.preventDefault(); run('k', async () => { const r = await api.post('/integrations/api-keys', { name: keyName, customer_id: keyCustomer ? Number(keyCustomer) : null }); setKeyName(''); setKeyCustomer(''); setShown({ title: `API key “${r.name}”`, rows: [['Key', r.key]] }); data.reload(); }); }}>
          <Input value={keyName} onChange={(e) => setKeyName(e.target.value)} placeholder="Name, e.g. Acme SAP middleware" aria-label="Key name" />
          <Select value={keyCustomer} onChange={(e) => setKeyCustomer(e.target.value)} placeholder="Our own systems (all data)" aria-label="For customer" options={customers.map((c) => ({ value: String(c.id), label: `For ${c.company}` }))} />
          <Button type="submit" busy={busy === 'k'} disabled={keyName.trim().length < 2}>Create key</Button>
        </form>
        <Table rows={keys} empty="No API keys yet." columns={[
          { label: 'Name', render: (k) => <>{k.name}<div className="small muted">{k.customer_id ? `For ${customers.find((c) => c.id === k.customer_id)?.company || 'a customer'}` : 'Our own systems'}</div></> }, { label: 'Key', render: (k) => <span className="mono small">{k.prefix}…</span> },
          { label: 'Created', render: (k) => fmtDateTime(k.created_at) }, { label: 'Last used', render: (k) => (k.last_used_at ? fmtDateTime(k.last_used_at) : 'Never') },
          { label: '', render: (k) => (k.revoked_at ? <Badge color="gray">revoked</Badge> : <Button small variant="ghost" busy={busy === `r${k.id}`} onClick={() => run(`r${k.id}`, async () => { await api.del(`/integrations/api-keys/${k.id}`); data.reload(); }, 'Key revoked')}>Revoke</Button>) },
        ]} />
      </Card>

      {newLink && (
        <Modal title="Connect a customer on VendorGate" onClose={() => setNewLink(null)} footer={<Button busy={busy === 'nl'} disabled={newLink.name.trim().length < 2} onClick={() => run('nl', async () => {
          const r = await api.post('/integrations/links', { name: newLink.name, customer_id: newLink.customer_id ? Number(newLink.customer_id) : null });
          setNewLink(null); data.reload();
          setShown({ title: `Give these to ${r.name}`, rows: [['Address', `${base}/inbound/vendorgate/${r.url_token}`], ['Signing secret', r.secret]] });
        })}>Connect</Button>}>
          <Field label="Name"><Input value={newLink.name} onChange={(e) => setNewLink({ ...newLink, name: e.target.value })} placeholder="e.g. Acme Industries — VendorGate" /></Field>
          <Field label="Customer" hint="RFQs made from their purchase orders are for this customer."><Select value={newLink.customer_id} onChange={(e) => setNewLink({ ...newLink, customer_id: e.target.value })}
            placeholder="Choose later" options={customers.map((c) => ({ value: String(c.id), label: c.company }))} /></Field>
        </Modal>
      )}
      {reply && <RepliesModal reply={reply} setReply={setReply} onSaved={() => data.reload()} />}
      {shown && (
        <Modal title={shown.title} onClose={() => setShown(null)} footer={<Button onClick={() => setShown(null)}>Done</Button>}>
          <div className="alert alert-warning small">Copy these now — the secret won't be shown again.</div>
          {shown.rows.map(([label, value]) => (
            <Field key={label} label={label}><div className="row gap-sm"><span className="mono small break">{value}</span><Button small variant="ghost" onClick={() => navigator.clipboard?.writeText(value)}>Copy</Button></div></Field>
          ))}
        </Modal>
      )}
    </div>
  );
}

/** Where events go back to the customer's VendorGate, and the delivery log (failures are retried; resend by hand). */
function RepliesModal({ reply, setReply, onSaved }) {
  const { link } = reply;
  const log = useLoad(() => api.get(`/integrations/links/${link.id}/deliveries`), [link.id]);
  const [busy, run] = useAction();
  const save = (clear) => run('save', async () => {
    await api.put(`/integrations/links/${link.id}/reply`, clear ? { url: '' } : { url: reply.url.trim(), secret: reply.secret.trim() || undefined });
    onSaved(); setReply(null);
  }, clear ? 'Replies switched off' : 'Saved');
  return (
    <Modal wide title={`Replies to ${link.name}`} onClose={() => setReply(null)} footer={<>
      {link.reply_ready && <Button variant="ghost" busy={busy === 'save'} onClick={() => save(true)}>Stop replies</Button>}
      <Button busy={busy === 'save'} disabled={!reply.url.trim() || (!link.reply_ready && !reply.secret.trim())} onClick={() => save(false)}>Save</Button>
    </>}>
      <p className="small muted">In their VendorGate: Administration → Integrations → Freight forwarders → your company. Copy the <b>address</b> and <b>signing secret</b> shown there.</p>
      <Field label="Their address"><Input value={reply.url} onChange={(e) => setReply({ ...reply, url: e.target.value })} placeholder="https://…/api/v1/inbound/quayly/…" /></Field>
      <Field label="Signing secret" hint={link.reply_ready ? 'Leave empty to keep the one saved.' : 'Starts with whsec_'}><Input value={reply.secret} onChange={(e) => setReply({ ...reply, secret: e.target.value })} placeholder="whsec_…" /></Field>
      <h4>Sent to them</h4>
      {!log.data ? <Loading /> : (
        <Table rows={log.data} empty="Nothing sent yet." columns={[
          { label: 'Event', render: (d) => <span className="mono small">{d.event}</span> },
          { label: 'When', render: (d) => fmtDateTime(d.created_at) },
          { label: 'Result', render: (d) => <><Badge color={d.status === 'SENT' ? 'green' : d.status === 'GAVE_UP' ? 'red' : 'amber'}>{STATUS_LABEL[d.status] || d.status}</Badge>
            {d.status !== 'SENT' && <div className="small muted">{d.error || (d.http_status ? `HTTP ${d.http_status}` : '')}{d.next_attempt_at ? ` · tries again ${fmtDateTime(d.next_attempt_at)}` : ''}</div>}</> },
          { label: '', render: (d) => d.status !== 'SENT' && <Button small variant="ghost" busy={busy === `r${d.id}`} onClick={() => run(`r${d.id}`, async () => { await api.post(`/integrations/deliveries/${d.id}/resend`); log.reload(); })}>Send again</Button> },
        ]} />
      )}
    </Modal>
  );
}
const STATUS_LABEL = { SENT: 'Delivered', FAILED: 'Failed, will retry', GAVE_UP: 'Gave up', PENDING: 'Sending' };
