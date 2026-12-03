import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Pager } from '@integrata/ui';
import { api } from '../api.js';
import { useCan } from '../components/session.js';
import { PageHeader, Card, Table, Button, Badge, Modal, Tabs, Loading, useLoad, useAction, fmtDate, fmtDateTime } from '../components/ui.jsx';

const STATUS_TABS = [
  { key: 'expected', label: 'Expected' }, { key: 'shipped', label: 'Shipped' }, { key: 'cancelled', label: 'Cancelled' }, { key: '', label: 'All' },
];
const COLOR = { expected: 'blue', ready: 'amber', shipped: 'green', cancelled: 'gray' };
const qty = (l) => (l.quantity !== null && l.quantity !== undefined ? `${l.quantity}${l.uom ? ` ${l.uom}` : ''}` : '');
const origin = (s) => [s?.city, s?.country].filter(Boolean).join(', ');

/**
 * Expected shipments ("Get freight rates" starts a freight RFQ to partner agents — not the buyer's goods RFQ): purchase orders your customers' buyers have issued to their suppliers (sent by their VendorGate, or
 * posted to the API). Make an RFQ from one as soon as it arrives, before the supplier's goods are ready.
 */
export default function ExpectedShipments() {
  const can = useCan();
  const nav = useNavigate();
  const [status, setStatus] = useState('expected');
  const [page, setPage] = useState(1);
  const list = useLoad(() => api.get(`/shipment-projections?page=${page}${status ? `&status=${status}` : ''}`), [status, page]);
  const [open, setOpen] = useState(null);
  const [busy, run] = useAction();
  const makeRfq = (p) => run(`r${p.id}`, async () => { const rfq = await api.post(`/shipment-projections/${p.id}/rfq`); nav(`/rfqs/${rfq.id}`); }, null);

  return (
    <div>
      <PageHeader title="Expected shipments" sub="Purchase orders your customers have issued to their suppliers — quote the freight before the goods are ready." />
      <Tabs tabs={STATUS_TABS} active={status} onChange={(k) => { setStatus(k); setPage(1); }} />
      <Card>
        {!list.data ? <Loading /> : (
          <>
            <Table rows={list.data.items} empty="Nothing here. Purchase orders appear when a customer's VendorGate sends them (Administration → Integrations)." onRowClick={setOpen} columns={[
              { label: 'Purchase order', render: (p) => <><strong>{p.po_number}</strong>{p.revision ? <span className="small muted"> rev {p.revision}</span> : null}<div className="small muted">{p.customer_name || p.buyer?.entity?.name || p.buyer_ref}</div></> },
              { label: 'Supplier', render: (p) => <>{p.supplier?.name || p.supplier?.code}<div className="small muted">{origin(p.supplier)}</div></> },
              { label: 'To', render: (p) => p.ship_to?.name || '—' },
              { label: 'Goods', render: (p) => <span className="small">{(p.lines || []).slice(0, 2).map((l) => `${l.description}${qty(l) ? ` × ${qty(l)}` : ''}`).join('; ')}{p.lines?.length > 2 ? ` +${p.lines.length - 2} more` : ''}</span> },
              { label: 'Incoterm', render: (p) => p.incoterm || '—' },
              { label: 'Need by', render: (p) => (p.need_by ? fmtDate(p.need_by) : '—') },
              { label: 'Status', render: (p) => <Badge color={COLOR[p.status]}>{p.status}</Badge> },
              { label: '', render: (p) => (p.rfq_id
                ? <Button small variant="ghost" onClick={(e) => { e.stopPropagation(); nav(`/rfqs/${p.rfq_id}`); }}>{p.rfq_ref}</Button>
                : can('rfqs.edit') && p.status !== 'cancelled' && <Button small busy={busy === `r${p.id}`} onClick={(e) => { e.stopPropagation(); makeRfq(p); }}>Get freight rates</Button>) },
            ]} />
            <Pager page={page} pageSize={50} total={list.data.total} onPage={setPage} />
          </>
        )}
      </Card>
      {open && <Detail p={open} onClose={() => setOpen(null)} onRfq={() => makeRfq(open)} canEdit={can('rfqs.edit')} busy={busy}
        onStatus={(st) => run(`s${open.id}`, async () => { await api.post(`/shipment-projections/${open.id}/status`, { status: st }); setOpen(null); list.reload(); },
          st === 'cancelled' ? `${open.po_number} marked as not handled` : `${open.po_number} is expected again`)} />}
    </div>
  );
}

function Detail({ p, onClose, onRfq, onStatus, canEdit, busy }) {
  const footer = canEdit ? (
    <>
      {p.status === 'cancelled'
        ? <Button variant="ghost" busy={busy === `s${p.id}`} onClick={() => onStatus('expected')}>Expect it again</Button>
        : !p.rfq_id && <Button variant="ghost" busy={busy === `s${p.id}`} onClick={() => onStatus('cancelled')}>We won't handle this</Button>}
      {!p.rfq_id && p.status !== 'cancelled' && <Button busy={busy === `r${p.id}`} onClick={onRfq}>Get freight rates</Button>}
    </>
  ) : null;
  return (
    <Modal wide title={`Purchase order ${p.po_number}${p.revision ? ` (rev ${p.revision})` : ''}`} onClose={onClose} footer={footer}>
      <div className="grid cols-3 small">
        <div><div className="muted">Customer</div>{p.customer_name || '—'}<div className="muted">{p.buyer?.entity?.name}{p.buyer?.name ? ` · ${p.buyer.name}` : ''}</div></div>
        <div><div className="muted">Supplier</div>{p.supplier?.name || p.supplier?.code}<div className="muted">{origin(p.supplier)}</div></div>
        <div><div className="muted">Incoterm · value</div>{p.incoterm || '—'}{p.total ? ` · ${p.total.currency} ${p.total.amount}` : ''}<div className="muted">Need by {p.need_by ? fmtDate(p.need_by) : '—'}{p.ship_to ? ` · to ${p.ship_to.name}` : ''}</div></div>
      </div>
      <Table rows={p.lines || []} columns={[
        { label: '#', render: (l) => l.lineNo }, { label: 'Item', render: (l) => <>{l.description}{l.itemCode ? <span className="small muted"> {l.itemCode}</span> : null}</> },
        { label: 'Quantity', render: (l) => qty(l) || '—' }, { label: 'HS code', render: (l) => l.hsn || '—' }, { label: 'Need by', render: (l) => (l.needByDate ? fmtDate(l.needByDate) : '—') },
      ]} />
      {p.readiness && !p.shipment && <div className="alert alert-info small">Goods ready {fmtDate(p.readiness.readyDate)} (readiness notice {p.readiness.number})
        {[p.readiness.packages && `${p.readiness.packages} ${p.readiness.packageType || 'packages'}`, p.readiness.grossWeightKg && `${p.readiness.grossWeightKg} kg`, p.readiness.volumeCbm && `${p.readiness.volumeCbm} cbm`].filter(Boolean).map((x) => ` · ${x}`).join('')}
        {p.readiness.pickup?.name ? ` · pick up at ${[p.readiness.pickup.name, p.readiness.pickup.city].filter(Boolean).join(', ')}` : ''}
        {p.readiness.contact?.name ? ` · contact ${p.readiness.contact.name}${p.readiness.contact.email ? ` (${p.readiness.contact.email})` : ''}` : ''}</div>}
      {p.shipment && <div className="alert alert-success small">Shipment notice {p.shipment.number}{p.shipment.shipDate ? ` · shipped ${fmtDate(p.shipment.shipDate)}` : ''}{p.shipment.carrier ? ` · ${p.shipment.carrier}` : ''}{p.shipment.trackingNo ? ` · ${p.shipment.trackingNo}` : ''}</div>}
      <div><div className="muted small">History</div>
        <ul className="small plain">{(p.history || []).slice().reverse().map((h, i) => <li key={i}>{fmtDateTime(h.at)} — {h.note}</li>)}</ul></div>
    </Modal>
  );
}
