// Reusable UI building blocks. Every page composes these — no page-specific copies.
import { useCallback, useEffect, useState } from 'react';
import { NavLink } from 'react-router-dom';
import { Alert, Badge as KitBadge, Button as KitButton, Modal as KitModal, Spinner as KitSpinner, Card as KitCard, PageHeader as KitPageHeader,
  Field as KitField, FieldGrid, Table as KitTable, Stat as KitStat, ToastProvider, useToast, money as kitMoney, num, fmtDate, fmtDateTime } from '@integrata/ui';

export { Alert };

// Buttons, badges, the modal, alerts and the spinner come from the Integrata UI kit; these wrappers only keep
// Quayly's existing prop names (variant="ghost", color="green", wide) so pages don't change.
const VARIANTS = { ghost: 'secondary' };
export function Button({ variant = 'primary', ...p }) {
  return <KitButton variant={VARIANTS[variant] || variant} {...p} />;
}

export const Spinner = () => <KitSpinner small />;

// Card, page header, fields, tables, stat tiles, toasts and number / date formats come from the Integrata UI kit;
// these wrappers keep Quayly's prop names (hint, tone="warn", cols) so pages don't change.
export const Card = (p) => <KitCard {...p} />;
export const PageHeader = (p) => <KitPageHeader {...p} />;
export function Field({ label, hint, children, span }) {
  return <KitField label={label} help={hint} span={span}>{children}</KitField>;
}

export const Input = (p) => <input className="input" {...p} value={p.value ?? ''} />;
export const Textarea = (p) => <textarea className="input" rows={p.rows || 4} {...p} value={p.value ?? ''} />;

export function Select({ options, value, onChange, placeholder, ...p }) {
  return (
    <select className="input" value={value ?? ''} onChange={onChange} {...p}>
      {placeholder !== undefined && <option value="">{placeholder}</option>}
      {options.map((o) => {
        const v = typeof o === 'object' ? o.value : o;
        const l = typeof o === 'object' ? o.label : o;
        return <option key={v} value={v}>{l}</option>;
      })}
    </select>
  );
}

export function Check({ label, checked, onChange }) {
  return (
    <label className="check">
      <input type="checkbox" checked={!!checked} onChange={(e) => onChange(e.target.checked)} />
      <span>{label}</span>
    </label>
  );
}

/** Generic form bound to an object: fields = [{ key, label, type, options, span, hint, disabled }] */
export function FormGrid({ fields, value, onChange, cols = 3 }) {
  const set = (k, v) => onChange({ ...value, [k]: v });
  return (
    <FieldGrid cols={cols}>
      {fields.map((f) => (
        <Field key={f.key} label={f.label} hint={f.hint} span={f.span}>
          {f.type === 'select' ? (
            <Select options={f.options} value={value[f.key]} placeholder={f.placeholder ?? ''} disabled={f.disabled} onChange={(e) => set(f.key, e.target.value)} />
          ) : f.type === 'textarea' ? (
            <Textarea rows={f.rows} value={value[f.key]} disabled={f.disabled} onChange={(e) => set(f.key, e.target.value)} placeholder={f.placeholder} />
          ) : f.type === 'checkbox' ? (
            <Check label={f.checkLabel || ''} checked={value[f.key]} onChange={(v) => set(f.key, v)} />
          ) : (
            <Input type={f.type || 'text'} value={value[f.key]} placeholder={f.placeholder} disabled={f.disabled} onChange={(e) => set(f.key, f.type === 'number' ? (e.target.value === '' ? '' : Number(e.target.value)) : e.target.value)} />
          )}
        </Field>
      ))}
    </FieldGrid>
  );
}

export const Table = (p) => <KitTable {...p} />;

const STATUS_COLORS = {
  draft: 'grey', pending: 'grey', sent: 'blue', reminded: 'amber', replied: 'green', quoting: 'blue', quoted: 'purple', awarded: 'green', closed: 'grey', failed: 'red', declined: 'red',
  lost: 'red', expired: 'grey', superseded: 'grey', new: 'amber', enquiry: 'amber', requester: 'purple',
  parsed: 'green', parsing: 'blue', error: 'red', no_quote: 'amber', unmatched: 'amber', ignored: 'grey', accepted: 'green', cancelled: 'grey',
};
const TONES = { grey: 'neutral', gray: 'neutral', blue: 'info', green: 'success', amber: 'warning', red: 'error', purple: 'accent' };
export function Badge({ children, color }) {
  const c = color || STATUS_COLORS[children] || 'grey';
  return <KitBadge tone={TONES[c] || c}>{String(children).replace(/_/g, ' ')}</KitBadge>;
}

/** Quayly's wide dialogs (comparisons, side-by-side forms) use the kit's extra-wide size. */
export function Modal({ wide, children, ...p }) {
  return <KitModal size={wide ? 'xl' : 'normal'} {...p}><div className="stack">{children}</div></KitModal>;
}

export function Tabs({ tabs, active, onChange }) {
  return (
    <div className="tabs">
      {tabs.map((t) => (
        <button key={t.key} className={`tab${active === t.key ? ' active' : ''}`} onClick={() => onChange(t.key)}>
          {t.label}
          {t.count ? <span className="tab-count">{t.count}</span> : null}
        </button>
      ))}
    </div>
  );
}

const STAT_TONES = { warn: 'warning', good: 'success', bad: 'error' };
export const Stat = ({ label, value, tone }) => <KitStat label={label} value={value} tone={STAT_TONES[tone] || tone || undefined} />;

/** Money with its currency code ("USD 12,500.00"); without a currency, just the amount with two decimals. */
export const money = (n, cur) => (n === null || n === undefined || n === '' ? '—' : cur ? kitMoney(n, cur, { display: 'code' }) : num(Number(n), { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
export { fmtDate, fmtDateTime };

export { ToastProvider, useToast };

/** Load data with loading/error state and a reload function. */
/**
 * Load data for a page. `refresh` (ms) reloads quietly in the background while the tab is visible,
 * so new mail, replies and status changes appear without clicking anything.
 */
export function useLoad(fn, deps = [], { refresh } = {}) {
  const [state, setState] = useState({ data: null, loading: true, error: null });
  const load = useCallback(async (quiet) => {
    if (quiet !== true) setState((s) => ({ ...s, loading: true }));
    try {
      setState({ data: await fn(), loading: false, error: null });
    } catch (e) {
      if (quiet === true) return; // a failed background refresh keeps what is on screen
      setState({ data: null, loading: false, error: e.message });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (!refresh) return undefined;
    const tick = () => { if (document.visibilityState === 'visible') load(true); };
    const t = setInterval(tick, refresh);
    document.addEventListener('visibilitychange', tick);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', tick); };
  }, [load, refresh]);
  return { ...state, reload: load, setData: (d) => setState((s) => ({ ...s, data: typeof d === 'function' ? d(s.data) : d })) };
}

/** Wrap an async action with busy flag + toast on error. */
export function useAction() {
  const toast = useToast();
  const [busy, setBusy] = useState(null);
  const run = useCallback(async (key, fn, okMsg) => {
    setBusy(key);
    try {
      const r = await fn();
      if (okMsg) toast(okMsg);
      return r;
    } catch (e) {
      toast(e.message, 'error');
      return undefined;
    } finally {
      setBusy(null);
    }
  }, [toast]);
  return [busy, run];
}

export const Loading = () => <div className="loading"><Spinner /> Loading…</div>;
export const ErrorBox = ({ error }) => <Alert kind="error">{error}</Alert>;

/** Vertical sub-menu for sections inside a page (e.g. Settings). items: [{ to, label, hint }] or [{ group }] headings */
export function SideMenu({ title, items }) {
  return (
    <nav className="subnav">
      {title && <div className="subnav-title">{title}</div>}
      {items.map((i) => i.group ? <div key={`g-${i.group}`} className="subnav-group">{i.group}</div> : (
        <NavLink key={i.to} to={i.to} className="subnav-item">
          <span>{i.label}</span>
          {i.hint && <small>{i.hint}</small>}
        </NavLink>
      ))}
    </nav>
  );
}

/** Show content but switch off every button and field inside it (for roles that may look but not change). */
export function ReadOnly({ when, note = "View only — your role can't change this.", children }) {
  if (!when) return children;
  return (
    <fieldset disabled className="readonly">
      <div className="readonly-note small muted">{note}</div>
      {children}
    </fieldset>
  );
}

/** File types the AI can read from emails and uploads (keep in step with server/services/extract.js). */
export const READABLE_FILES = '.pdf,.xlsx,.xls,.csv,.ods,.docx,.txt,.png,.jpg,.jpeg,.gif,.webp';

/** A charge line's rate as shown: a percentage for percentage bases (CC fee 2%), otherwise money. */
export const rateText = (l) => (String(l.basis || '').startsWith('pct_') ? `${Number(l.rate)}%` : money(l.rate, l.currency));
