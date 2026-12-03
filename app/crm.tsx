'use client';

import React, { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';



type User = { id: string; name: string; role: string; email: string; avatar?: boolean };
type Lead = {
  id: string; name: string; email: string; phone: string; source: string; value: number; stage: string;
  expectedClose: string; assignee: string; notes: string; version?: number; score: number; tier: string;
  firstResponseAt?: string; reasons: { label: string; weight: number }[];
};
type Metrics = { label: string; revenue: number; active: number; conversion: number; pipeline: number };
type Overview = { total: number; attention: Lead[]; history: Metrics[] };
type Responses = { name: string; total: number; responded: number; within24: number; within48: number; overdue24: number; overdue48: number };
type Admin = { forecast: number; sources: [string, number][]; response: Responses[] };
type Page = 'Overview' | 'Leads' | 'Duplicate Leads' | 'Admin' | 'Profile';

class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
async function api<T>(path: string, method = 'GET', body?: object | File): Promise<T> {
  const file = body instanceof File;
  const response = await fetch('/api/' + path, {
    method,
    ...(body ? { headers: { 'Content-Type': file ? body.type : 'application/json' }, body: file ? body : JSON.stringify(body) } : {}),
  });
  if (response.status === 204) return undefined as T;
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401 && path !== 'login') window.dispatchEvent(new Event('session-expired'));
    throw new ApiError(response.status, data.error || 'Request failed');
  }
  return data as T;
}
const money = new Intl.NumberFormat('en-PK', { style: 'currency', currency: 'PKR', maximumFractionDigits: 0 }).format;

function useData<T>(path: string, revision: number) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState('');
  useEffect(() => {
    let ignore = false;
    setData(undefined);
    setError('');
    api<T>(path).then(value => { if (!ignore) setData(value); }).catch(error => { if (!ignore) setError(error.message); });
    return () => { ignore = true; };
  }, [path, revision]);
  return { data, error };
}
function Status({ error, children }: { error?: string; children?: ReactNode }) {
  return error ? <p className="error" role="alert">{error}</p> : <p className="muted" role="status">{children || 'Loading…'}</p>;
}
function formValues(event: FormEvent<HTMLFormElement>) {
  event.preventDefault();
  return Object.fromEntries(new FormData(event.currentTarget));
}
function LeadTable({ leads, open }: { leads: Lead[]; open: (lead: Lead) => void }) {
  if (!leads.length) return <Status>No leads to display.</Status>;
  return <div className="scroll"><table><thead><tr>{['Lead', 'Source', 'Stage', 'Priority', 'Score', 'Value'].map(label => <th key={label}>{label}</th>)}</tr></thead>
    <tbody>{leads.map(lead => <tr key={lead.id}>
      <td><button className="link" onClick={() => open(lead)}>{lead.name}</button></td>
      <td>{lead.source}</td><td className="stage">{lead.stage}</td><td><span className={'pill ' + lead.tier.toLowerCase()}>{lead.tier}</span></td>
      <td title={lead.reasons?.map(reason => reason.label).join(', ')}>{lead.score}/100</td><td>{money(lead.value)}</td>
    </tr>)}</tbody></table></div>;
}
function Chart({ title, series, format = String }: { title: string; series: [string, number][]; format?: (value: number) => string }) {
  const maximum = Math.max(1, ...series.map(([, value]) => value));
  return <section className="card"><h2>{title}</h2>{series.length ? <ul className="chart" aria-label={title}>
    {series.map(([label, value]) => <li key={label}><span>{label}</span><div aria-hidden="true"><i style={{ width: (100 * value / maximum) + '%' }} /></div><strong>{format(value)}</strong></li>)}
  </ul> : <Status>No data available.</Status>}</section>;
}
function Dashboard({ revision, open }: { revision: number; open: (lead: Lead) => void }) {
  const [period, setPeriod] = useState('Daily');
  const { data, error } = useData<Overview>('overview?period=' + period, revision);
  return <>
    <section className="card total"><div><h2>Total Leads</h2><strong>{data?.total ?? '—'}</strong></div>
      <label>Time period <select value={period} onChange={event => setPeriod(event.target.value)}>
        {['Daily', 'Weekly', 'Monthly', 'Yearly'].map(option => <option key={option}>{option}</option>)}</select></label>
    </section>
    {data ? <>
      <section className="card"><h2>Needs Your Attention</h2><LeadTable leads={data.attention} open={open} /></section>
      <div className="grid">
        <Chart title="Revenue by close month" series={data.history.map(item => [item.label, item.revenue])} format={money} />
        <Chart title="Active leads by intake month" series={data.history.map(item => [item.label, item.active])} />
        <Chart title="Conversion rate by intake month" series={data.history.map(item => [item.label, item.conversion])} format={value => value + '%'} />
        <Chart title="Pipeline value by intake month" series={data.history.map(item => [item.label, item.pipeline])} format={money} />
      </div></> : <Status error={error} />}
  </>;
}
function LeadsPage({ revision, open }: { revision: number; open: (lead?: Lead) => void }) {
  const [page, setPage] = useState(0);
  const { data, error } = useData<{ items: Lead[]; next: boolean }>('leads?page=' + page, revision);
  return <section className="card"><header className="section-head"><h2>Lead records</h2><button onClick={() => open()}>Add lead</button></header>
    {data ? <LeadTable leads={data.items} open={open} /> : <Status error={error} />}
    <div className="actions"><button disabled={!page} onClick={() => setPage(page - 1)}>Previous</button><span>Page {page + 1}</span><button disabled={!data?.next} onClick={() => setPage(page + 1)}>Next</button></div>
  </section>;
}
function Duplicates({ revision, open }: { revision: number; open: (lead: Lead) => void }) {
  const { data, error } = useData<[string, Lead[]][]>('duplicates', revision);
  return data ? data.length ? data.map(([key, group]) => <section className="card" key={key}><h2>{key}</h2><LeadTable leads={group} open={open} /></section>) : <section className="card"><Status>No matching email addresses or phone numbers.</Status></section> : <Status error={error} />;
}
function LeadEditor({ lead, revision, close, saved }: { lead?: Lead; revision: number; close: () => void; saved: () => void }) {
  const { data: team } = useData<User[]>('team', revision);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const execute = async (work: () => Promise<unknown>) => {
    setBusy(true); setError('');
    try { await work(); saved(); }
    catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  };
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return <dialog ref={dialog} onCancel={close} aria-labelledby="editor-title"><form onSubmit={event => {
    const values = formValues(event);
    void execute(() => api(lead ? 'leads/' + lead.id : 'leads', lead ? 'PUT' : 'POST', { ...values, value: Number(values.value), version: lead?.version ?? 0 }));
  }}>
    <header className="section-head"><h2 id="editor-title">{lead ? 'Edit lead' : 'New lead'}</h2><button type="button" className="secondary" onClick={close}>Close</button></header>
    <div className="grid">
      <label>Name<input name="name" required maxLength={120} defaultValue={lead?.name} /></label>
      <label>Email<input name="email" type="email" maxLength={254} defaultValue={lead?.email} /></label>
      <label>Phone<input name="phone" type="tel" maxLength={35} placeholder="+92…" defaultValue={lead?.phone ? '+' + lead.phone : ''} /></label>
      <label>Source<input name="source" required maxLength={80} defaultValue={lead?.source} /></label>
      <label>Value (PKR)<input name="value" type="number" min="0" max="1000000000000" step="0.01" defaultValue={lead?.value ?? 0} /></label>
      <label>Stage<select name="stage" defaultValue={lead?.stage || 'new'}>{['new', 'qualified', 'won', 'lost'].map(stage => <option key={stage}>{stage}</option>)}</select></label>
      <label>Expected close<input name="expectedClose" type="date" defaultValue={lead?.expectedClose} /></label>
      <label>Assignee<select name="assignee" defaultValue={lead?.assignee || ''}><option value="">Unassigned</option>
        {!team && lead?.assignee && <option value={lead.assignee}>Current assignee</option>}
        {team?.map(user => <option key={user.id} value={user.id}>{user.name}</option>)}</select></label>
    </div>
    <label>Notes<textarea name="notes" maxLength={4000} defaultValue={lead?.notes} /></label>
    {error && <Status error={error} />}
    <div className="actions"><button disabled={busy}>Save lead</button>{lead && (lead.firstResponseAt
      ? <span>First response recorded</span>
      : <button type="button" className="secondary" disabled={busy} onClick={() => void execute(() => api('leads/' + lead.id + '/response', 'POST'))}>Record first response</button>)}</div>
  </form>{lead && <LeadConversation lead={lead} />}</dialog>;
}
function AdminPage({ revision, refresh }: { revision: number; refresh: () => void }) {
  const { data, error } = useData<Admin>('admin', revision);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  return data ? <>
    <div className="grid">
      <section className="card total"><div><h2>30-day sales forecast</h2><strong>{money(data.forecast)}</strong><p className="muted">Open leads with a close date, weighted at 15% for new and 55% for qualified.</p></div></section>
      <Chart title="Lead source distribution" series={data.sources} />
    </div>
    <section className="card"><h2>Team first-response performance</h2><div className="scroll"><table><thead><tr>
      {['Team member', 'Leads', 'Responded', 'Within 24h', 'Within 48h', 'Waiting >24h', 'Waiting >48h'].map(label => <th key={label}>{label}</th>)}
    </tr></thead><tbody>{data.response.map((row, index) => <tr key={index}>
      <td>{row.name}</td><td>{row.total}</td><td>{row.responded}</td><td>{row.within24}</td><td>{row.within48}</td><td>{row.overdue24}</td><td>{row.overdue48}</td>
    </tr>)}</tbody></table></div></section>
    <section className="card"><h2>Add team member</h2><form onSubmit={async event => {
      const form = event.currentTarget; const values = formValues(event);
      setBusy(true);
      try { await api('team', 'POST', values); form.reset(); setMessage('Team member created.'); refresh(); }
      catch (error) { setMessage((error as Error).message); }
      finally { setBusy(false); }
    }}><div className="grid">
      <label>Name<input name="name" required /></label><label>Email<input name="email" type="email" required /></label>
      <label>Initial password<input name="password" type="password" autoComplete="new-password" minLength={16} maxLength={128} required /></label>
      <label>Role<select name="role"><option value="staff">Staff</option><option value="admin">Administrator</option></select></label>
    </div><button disabled={busy}>Create account</button><p role="status">{message}</p></form></section><AdminSettings />
  </> : <Status error={error} />;
}
function Profile({ user, updated, signedOut }: { user: User; updated: () => void; signedOut: () => void }) {
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const run = async (action: () => Promise<void>) => {
    setBusy(true); setMessage('');
    try { await action(); } catch (error) { setMessage((error as Error).message); } finally { setBusy(false); }
  };
  return <><section className="card"><h2>Profile picture</h2><p>{user.name} · {user.email}</p>
    <label>Choose image (PNG, JPEG or WebP, up to 1 MB)<input type="file" disabled={busy} accept="image/png,image/jpeg,image/webp" onChange={event => {
      const file = event.target.files?.[0];
      if (file) void run(async () => {
        if (file.size > 1024 * 1024) throw new Error('Choose an image under 1 MB.');
        await api('me/avatar', 'PUT', file); updated(); setMessage('Profile picture updated.');
      });
    }} /></label></section>
    <section className="card"><h2>Change password</h2><form onSubmit={event => {
      const values = formValues(event); void run(async () => { await api('me/password', 'PUT', values); signedOut(); });
    }}><label>Current password<input name="current" type="password" autoComplete="current-password" required /></label>
      <label>New password<input name="password" type="password" autoComplete="new-password" minLength={16} maxLength={128} required /></label>
      <button disabled={busy}>Change password</button></form><p role="status">{message}</p></section></>;
}
function Login({ authenticated }: { authenticated: () => Promise<void> }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  return <main className="login card"><h1>LeadSense</h1><h2>Sign in</h2><form onSubmit={async event => {
    setBusy(true); setError(''); const values = formValues(event);
    try { await api('login', 'POST', values); await authenticated(); }
    catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }}>
    <label>Email<input name="email" type="email" autoComplete="username" required /></label>
    <label>Password<input name="password" type="password" autoComplete="current-password" required /></label>
    {error && <Status error={error} />}<button disabled={busy}>Sign in</button>
  </form></main>;
}
export default function App() {
  const [user, setUser] = useState<User>();
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState<Page>('Overview');
  const [editor, setEditor] = useState<{ lead?: Lead }>();
  const [revision, setRevision] = useState(0);
  const [avatarRevision, setAvatarRevision] = useState(0);
  const [problem, setProblem] = useState('');
  const refresh = () => setRevision(value => value + 1);
  const open = (lead?: Lead) => {
    setProblem('');
    if (!lead) return setEditor({});
    api<Lead>('leads/' + lead.id).then(record => setEditor({ lead: record })).catch(error => setProblem(error.message));
  };
  const authenticated = async () => { setUser(await api<User>('me')); setProblem(''); };
  const signedOut = () => { setUser(undefined); setEditor(undefined); setPage('Overview'); };
  useEffect(() => {
    window.addEventListener('session-expired', signedOut);
    authenticated().catch(error => { if (!(error instanceof ApiError && error.status === 401)) setProblem(error.message); }).finally(() => setLoading(false));
    return () => window.removeEventListener('session-expired', signedOut);
  }, []);
  if (loading) return <main><Status /></main>;
  if (!user) return <>{problem && <Status error={problem} />}<Login authenticated={authenticated} /></>;
  const pages: Page[] = ['Overview', 'Leads', 'Duplicate Leads'];
  if (user.role !== 'staff') pages.push('Admin');
  pages.push('Profile');
  return <div className="layout">
    <aside><strong className="brand">LeadSense</strong><nav aria-label="CRM navigation">
      {pages.map(item => <button aria-current={page === item ? 'page' : undefined} key={item} onClick={() => { setEditor(undefined); setPage(item); }}>{item}</button>)}
    </nav></aside>
    <main><header className="top"><h1>{page}</h1><div className="actions">
      {user.avatar && <img className="avatar" src={'/api/me/avatar?v=' + avatarRevision} alt="" />}
      <span>{user.name}</span><button className="secondary" onClick={() => api('logout', 'POST').then(signedOut).catch(error => setProblem(error.message))}>Sign out</button>
    </div></header>
    {problem && <Status error={problem} />}
    {page === 'Overview' && <Dashboard revision={revision} open={open} />}
    {page === 'Leads' && <LeadsPage revision={revision} open={open} />}
    {page === 'Duplicate Leads' && <Duplicates revision={revision} open={open} />}
    {page === 'Admin' && <AdminPage revision={revision} refresh={refresh} />}
    {page === 'Profile' && <Profile user={user} updated={() => { setUser({ ...user, avatar: true }); setAvatarRevision(value => value + 1); }} signedOut={signedOut} />}
    {editor && <div className="overlay"><LeadEditor lead={editor.lead} revision={revision} close={() => setEditor(undefined)} saved={() => { setEditor(undefined); refresh(); }} /></div>}
    </main></div>;
}





type Consent = { whatsapp?: boolean; sms?: boolean; email?: boolean; conversion?: boolean; basis?: string };
type Message = { channel: string; direction: string; body: string; created_at: string };
type Job = { id: string };

function LeadConversation({ lead }: { lead: Lead }) {
  const [revision, setRevision] = useState(0);
  const { data: consent, error: consentError } = useData<Consent>('leads/' + lead.id + '/consent', revision);
  const { data: messages, error: messagesError } = useData<Message[]>('leads/' + lead.id + '/conversations', revision);
  const [status, setStatus] = useState('');
  const [job, setJob] = useState('');
  const [busy, setBusy] = useState(false);
  const base = 'leads/' + lead.id + '/';
  const run = async (action: () => Promise<unknown>, success: string) => {
    setBusy(true);
    try { await action(); setStatus(success); setRevision(value => value + 1); }
    catch (error) { setStatus((error as Error).message); }
    finally { setBusy(false); }
  };
  const queue = (path: string, body?: object) =>
    run(async () => { setJob((await api<Job>(base + path, 'POST', body)).id); }, 'Queued for processing.');
  return <section className="card">
    <h2>Contact permissions and conversations</h2>
    {consent ? <form onSubmit={event => {
      const fields = formValues(event);
      void run(() => api(base + 'consent', 'PUT', {
        basis: fields.basis, ...Object.fromEntries(['whatsapp', 'sms', 'email', 'conversion'].map(key => [key, !!fields[key]])),
      }), 'Consent saved.');
    }}>
      <label>Consent source or reference<input name="basis" maxLength={300} defaultValue={consent.basis} /></label>
      <div className="contact-options">{(['whatsapp', 'sms', 'email', 'conversion'] as const).map(key =>
        <label key={key}><input name={key} type="checkbox" defaultChecked={consent[key]} />{key === 'conversion' ? 'Share confirmed conversion' : key.toUpperCase()}</label>)}</div>
      <button disabled={busy}>Save permissions</button>
    </form> : <Status error={consentError} />}
    <form onSubmit={event => {
      const fields = formValues(event);
      const action = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value');
      void queue(action === 'outreach' ? 'outreach' : 'draft', fields);
    }}>
      <label>Incoming inquiry or approved message<textarea name="message" maxLength={4000} required /></label>
      <div className="actions">
        <button disabled={busy} value="draft">Generate draft</button>
        <button disabled={busy} value="outreach">Queue approved outreach</button>
        {lead.stage === 'won' && <button type="button" disabled={busy} onClick={() => void queue('conversion')}>Queue conversion</button>}
      </div>
    </form>
    <div className="actions">
      <button type="button" className="secondary" disabled={busy} onClick={() => setRevision(value => value + 1)}>Refresh conversation</button>
      {job && <JobStatus id={job} revision={revision} />}
    </div>
    <p role="status">{status}</p>
    {messages?.length ? <ul className="messages">{messages.map((message, index) =>
      <li key={message.created_at + index}><strong>{message.direction} · {message.channel}</strong><p>{message.body}</p></li>)}</ul>
      : <Status error={messagesError}>{messages ? 'No conversation activity yet.' : undefined}</Status>}
  </section>;
}
function JobStatus({ id, revision }: { id: string; revision: number }) {
  const { data, error } = useData<{ status: string }>('jobs/' + id, revision);
  return <Status error={error}>{data ? 'Job status · ' + data.status : undefined}</Status>;
}
const weightLabels = {
  has_email: 'Email supplied', has_phone: 'Phone supplied', has_value: 'Opportunity value recorded',
  has_close_date: 'Expected close date recorded', is_qualified: 'Qualified by staff',
};
function AdminSettings() {
  const [revision, setRevision] = useState(0);
  const { data: weights, error: sopError } = useData<Record<keyof typeof weightLabels, number>>('admin/sop', revision);
  const { data: knowledge, error: knowledgeError } = useData<{ id: string; title: string }[]>('admin/knowledge', revision);
  const [status, setStatus] = useState('');
  const [job, setJob] = useState('');
  const [busy, setBusy] = useState(false);
  const run = async (operation: () => Promise<unknown>, success: string) => {
    setBusy(true);
    try { await operation(); setStatus(success); setRevision(value => value + 1); }
    catch (error) { setStatus((error as Error).message); }
    finally { setBusy(false); }
  };
  return <>
    <section className="card"><h2>Scoring rules</h2>
      {weights ? <form onSubmit={event => {
        const fields = formValues(event);
        void run(() => api('admin/sop', 'PUT', Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, Number(value)]))), 'Scoring weights saved.');
      }}>
        <p className="muted">Weights must add up to 100. New and edited leads use the current rules.</p>
        <div className="grid">{Object.entries(weightLabels).map(([key, label]) => <label key={key}>{label}
          <input name={key} type="number" min={0} max={100} required defaultValue={weights[key as keyof typeof weights]} />
        </label>)}</div><button disabled={busy}>Save weights</button>
      </form> : <Status error={sopError} />}
    </section>
    <section className="card"><h2>Approved knowledge</h2>
      <form onSubmit={event => {
        const form = event.currentTarget, fields = formValues(event);
        void run(async () => { setJob((await api<Job>('admin/knowledge', 'POST', fields)).id); form.reset(); }, 'Article queued for indexing.');
      }}>
        <label>Title<input name="title" maxLength={120} required /></label>
        <label>Approved content<textarea name="content" maxLength={12000} required /></label>
        <div className="actions"><button disabled={busy}>Queue article</button>
          <button type="button" className="secondary" onClick={() => setRevision(value => value + 1)}>Refresh articles</button>
          {job && <JobStatus id={job} revision={revision} />}</div>
      </form>
      {knowledge?.length ? <ul>{knowledge.map(item => <li key={item.id}>{item.title} <button type="button" className="secondary" disabled={busy}
        onClick={() => void run(() => api('admin/knowledge/' + item.id, 'DELETE'), 'Article removed.')}>Remove</button></li>)}</ul>
        : <Status error={knowledgeError}>{knowledge ? 'No indexed articles yet.' : undefined}</Status>}
      <p role="status">{status}</p>
    </section>
  </>;
}

