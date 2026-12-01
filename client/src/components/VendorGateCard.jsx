import { api } from '../api.js';
import { Card, Button, Badge, Alert, useAction, fmtDateTime } from './ui.jsx';

/**
 * A job for a buyer on VendorGate (it came from their freight enquiry): what has gone back to their VendorGate.
 * The BL / AWB is sent by pressing the button; the invoice goes by itself once its number, date, amount, currency and
 * PDF ("Our invoice to the customer" under Documents) are all on the job. Server: services/freight.js.
 */
export default function VendorGateCard({ job, vg, onChanged, canManage }) {
  const [busy, run] = useAction();
  const sent = vg.sent || {};
  const pos = (vg.purchaseOrders || []).map((p) => p.poNumber).join(', ');
  return (
    <Card title={`Customer's VendorGate${vg.linkName ? ` — ${vg.linkName}` : ''}`}>
      {!vg.replyReady && <Alert kind="warning">Replies to this customer aren't set up, so nothing can be sent back yet. Add their address under Administration → Integrations → Replies.</Alert>}
      {pos && <p className="small muted">Purchase order {pos}</p>}
      <div className="row gap wrap">
        <div className="stack-sm">
          <b>BL / AWB</b>
          {sent.transportDocument ? <span className="small">Sent {sent.transportDocument.number} · {fmtDateTime(sent.transportDocument.at)}</span> : <span className="small muted">Not sent yet</span>}
          {canManage && <Button small variant={sent.transportDocument ? 'ghost' : 'primary'} disabled={!vg.replyReady} busy={busy === 'td'}
            onClick={() => run('td', async () => { await api.post(`/jobs/${job.id}/vendorgate/transport-document`); await onChanged(); }, 'BL / AWB sent to VendorGate')}>
            {sent.transportDocument ? 'Send BL / AWB again' : 'Send BL / AWB to VendorGate'}</Button>}
        </div>
        <div className="stack-sm">
          <b>Invoice</b>
          {sent.invoice ? <span className="small">Sent {sent.invoice.number} · {fmtDateTime(sent.invoice.at)}</span>
            : vg.invoiceGaps.length ? <span className="small muted">Goes by itself once the job has its {vg.invoiceGaps.join(', ')}.</span>
            : <span className="small muted">Ready to send</span>}
          {canManage && !vg.invoiceGaps.length && <Button small variant={sent.invoice ? 'ghost' : 'primary'} disabled={!vg.replyReady} busy={busy === 'inv'}
            onClick={() => run('inv', async () => { await api.post(`/jobs/${job.id}/vendorgate/invoice`, { again: !!sent.invoice }); await onChanged(); }, 'Invoice sent to VendorGate')}>
            {sent.invoice ? 'Send invoice again' : 'Send invoice'}</Button>}
        </div>
      </div>
      {sent.invoice && sent.invoice.number !== job.invoice_no && <Badge color="amber">The invoice number changed since it was sent</Badge>}
    </Card>
  );
}
