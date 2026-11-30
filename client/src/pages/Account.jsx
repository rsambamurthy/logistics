import { TwoStepCard } from '@integrata/ui';
import { api } from '../api.js';
import { PageHeader, Loading, useLoad } from '../components/ui.jsx';

/** The calls the kit's TwoStepCard needs. */
export const twoStepApi = {
  setup: () => api.post('/account/mfa/setup'),
  enable: async (code) => (await api.post('/account/mfa/enable', { code })).recovery_codes,
  disable: (body) => api.post('/account/mfa/disable', body),
};

/** My account (the user chip in the top bar): two-factor authentication. */
export default function Account({ user, tenant, setupOnly, onChange }) {
  const sec = useLoad(() => api.get('/account/security'));
  const changed = () => { sec.reload(); onChange?.(); };
  return (
    <div className="narrow-page">
      <PageHeader title="My account" sub={`${user.email} · ${tenant?.name || ''}`} />
      {setupOnly && <div className="alert alert-warning"><strong>{tenant?.name}</strong> requires two-factor authentication. Set it up below to continue.</div>}
      {!sec.data ? <Loading /> : <TwoStepCard enabled={sec.data.mfa_enabled} required={sec.data.mfa_required} autoStart={setupOnly} api={twoStepApi} onChange={changed} />}
      {sec.data?.mfa_enabled && !setupOnly && <p className="small muted">Recovery codes left: {sec.data.recovery_codes_left}. Lost your phone and codes? Ask an admin to reset two-factor authentication.</p>}
    </div>
  );
}
