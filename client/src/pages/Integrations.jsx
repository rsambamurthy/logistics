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
  if (!data.data) return <Loading />;
  const { keys, links, base } = data.data;
  const customers = (parties.data || []).filter((p) => p.is_customer);
  const address = (l) => `${base}/inbound/vendorgate/${l.url_token}`;

  return (
    <div>
      <PageHeader title="Integrations" sub="Connect customers' systems: purchase orders arrive here as soon as they are issued." />
      <Card title="Customers on VendorGate" actions={<Button onClick={() => setNewLink({ name: '', customer_id: '' })}>+ Connect a customer</Button>}>
        <p className="small muted">When a customer's buyer issues a purchase order in VendorGate, it can reach you straight away under <b>Expected shipments</b> (that menu appears once a customer is connected or an API key exists) — before the supplier's goods are ready. Connect the customer here, then give them the address and secret: they add it under Administration → Integrations → Webhooks in their VendorGate and choose “Purchase order issued” (and, if they like, revised and shipment notices).</p>
        <Table rows={links} empty="No customers connected yet." columns={[
          { label: 'Name', render: (l) => <>{l.name}<div className="small muted">{customers.find((c) => c.id === l.customer_id)?.company || 'No customer chosen'}</div></> },
          { label: 'Address', render: (l) => <span className="mono small break">{address(l)}</span> },
          { label: 'Last event', render: (l) => (l.last_event_at ? fmtDateTime(l.last_event_at) : 'None yet') },
          { label: 'Status', render: (l) => <Badge color={l.active ? 'green' : 'gray'}>{l.active ? 'on' : 'off'}</Badge> },
          { label: '', render: (l) => (
            <div className="row gap-sm end wrap">
              <Button small variant="ghost" onClick={() => navigator.clipboard?.writeText(address(l))}>Copy address</Button>
              <Button small variant="ghost" busy={busy === `s${l.id}`} onClick={() => run(`s${l.id}`, async () => { const r = await api.post(`/integrations/links/${l.id}/secret`); setShown({ title: `New signing secret for ${l.name}`, rows: [['Signing secret', r.secret]] }); })}>New secret</Button>
              <Button small variant="ghost" busy={busy === `a${l.id}`} onClick={() => run(`a${l.id}`, async () => { await api.patch(`/integrations/links/${l.id}`, { active: !l.active }); data.reload(); })}>{l.active ? 'Switch off' : 'Switch on'}</Button>
            </div>) },
        ]} />
      </Card>

      <Card title="API keys">
        <p className="small muted">For customers' ERPs or middleware that call Quayly's public API (send <span className="mono">Authorization: Bearer qy_…</span>). Description: <a href={`${base}/openapi.json`} target="_blank" rel="noreferrer">{base}/openapi.json</a></p>
        <form className="row gap-sm" onSubmit={(e) => { e.preventDefault(); run('k', async () => { const r = await api.post('/integrations/api-keys', { name: keyName }); setKeyName(''); setShown({ title: `API key “${r.name}”`, rows: [['Key', r.key]] }); data.reload(); }); }}>
          <Input value={keyName} onChange={(e) => setKeyName(e.target.value)} placeholder="Name, e.g. Acme SAP middleware" aria-label="Key name" />
          <Button type="submit" busy={busy === 'k'} disabled={keyName.trim().length < 2}>Create key</Button>
        </form>
        <Table rows={keys} empty="No API keys yet." columns={[
          { label: 'Name', render: (k) => k.name }, { label: 'Key', render: (k) => <span className="mono small">{k.prefix}…</span> },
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
