const hour = 3600000;
export const tiers = score => score >= 75 ? 'High' : score >= 45 ? 'Medium' : 'Low';

export function scoreLead(lead, modelScore) {
  const reasons = [];
  const add = (valid, weight, label) => { if (valid) reasons.push({ weight, label }); };
  add(!!lead.email, 20, 'Email supplied');
  add(!!lead.phone, 20, 'Phone supplied');
  add(lead.value > 0, 25, 'Opportunity value recorded');
  add(!!lead.expectedClose, 15, 'Expected close date recorded');
  add(lead.stage === 'qualified', 20, 'Qualified by staff');
  if (modelScore !== undefined) {
    for (const reason of reasons) reason.weight *= 0.7;
    reasons.push({ weight: modelScore * 0.3, label: 'Model intent score' });
  }
  return { score: Math.round(reasons.reduce((total, item) => total + item.weight, 0)), reasons };
}

export function duplicates(leads) {
  const keys = new Map();
  for (const lead of leads) {
    for (const [kind, value] of [['Email', lead.email], ['Phone', lead.phone]]) {
      if (!value) continue;
      const key = kind + ': ' + value;
      if (!keys.has(key)) keys.set(key, []);
      keys.get(key).push(lead);
    }
  }
  return [...keys].filter(([, group]) => group.length > 1);
}

const active = lead => lead.stage === 'new' || lead.stage === 'qualified';
const sum = leads => leads.reduce((total, lead) => total + lead.value, 0);

export function analytics(leads, now = Date.now()) {
  const open = leads.filter(active);
  const won = leads.filter(lead => lead.stage === 'won');
  const closed = leads.length - open.length;
  const sources = Object.create(null);
  for (const lead of leads) sources[lead.source] = (sources[lead.source] ?? 0) + 1;
  const forecast = open.filter(lead => {
    const close = Date.parse(lead.expectedClose);
    return close >= now - 24 * hour && close < now + 30 * 24 * hour;
  });
  return {
    revenue: sum(won), active: open.length, pipeline: sum(open),
    conversion: closed ? Math.round(won.length / closed * 1000) / 10 : 0,
    forecast: forecast.reduce((total, lead) => total + lead.value * (lead.stage === 'qualified' ? 0.55 : 0.15), 0),
    sources: Object.entries(sources).sort((a, b) => b[1] - a[1]),
  };
}

export function responseStats(leads, users, now = Date.now()) {
  return users.map(user => {
    const workload = leads.filter(lead => (lead.firstResponseBy || lead.assignee) === user.id);
    const delays = workload.filter(lead => lead.firstResponseAt).map(lead => (+new Date(lead.firstResponseAt) - +new Date(lead.createdAt)) / hour);
    const waiting = workload.filter(lead => !lead.firstResponseAt);
    return { name: user.name, total: workload.length, responded: delays.length,
      within24: delays.filter(delay => delay <= 24).length,
      within48: delays.filter(delay => delay <= 48).length,
      overdue24: waiting.filter(lead => now - +new Date(lead.createdAt) > 24 * hour).length,
      overdue48: waiting.filter(lead => now - +new Date(lead.createdAt) > 48 * hour).length,
    };
  });
}
