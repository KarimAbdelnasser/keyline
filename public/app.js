const $ = (s, r = document) => r.querySelector(s);
const el = (h) => { const t = document.createElement('template'); t.innerHTML = h.trim(); return t.content.firstElementChild; };
const state = { session: null, view: 'overview', me: null, series: null, log: null, lastTest: null, burst: null };

function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('on');
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('on'), 2200);
}
function fmt(n) { return new Intl.NumberFormat('en-US').format(n || 0); }
function ago(ts) {
  const s = Math.max(0, (Date.now() - new Date(ts).getTime()) / 1000);
  if (s < 60) return Math.round(s) + 's ago';
  if (s < 3600) return Math.round(s / 60) + 'm ago';
  if (s < 86400) return Math.round(s / 3600) + 'h ago';
  return Math.round(s / 86400) + 'd ago';
}
async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { 'content-type': 'application/json', authorization: state.session ? 'Bearer ' + state.session : '', ...(opts.headers || {}) },
  });
  const text = await res.text();
  let body; try { body = JSON.parse(text); } catch { body = { raw: text }; }
  return { status: res.status, body, headers: res.headers };
}
async function refresh() {
  const me = await api('/api/admin/me');
  if (me.status === 401) { localStorage.removeItem('keyline_session'); state.session = null; return boot(); }
  state.me = me.body;
  const [s, l] = await Promise.all([api('/api/admin/series'), api('/api/admin/log?limit=14')]);
  state.series = s.body.buckets || []; state.log = l.body.rows || [];
}

/* ---------- chart ---------- */
function chart(buckets) {
  const w = 720, h = 150, pad = 6;
  if (!buckets.length) return '<div class="muted">No traffic yet.</div>';
  const max = Math.max(1, ...buckets.map((b) => b.ok + b.limited));
  const step = (w - pad * 2) / Math.max(1, buckets.length - 1);
  const pts = buckets.map((b, i) => [pad + i * step, h - pad - ((b.ok + b.limited) / max) * (h - pad * 2)]);
  const line = pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ');
  const area = line + ` L${pts[pts.length - 1][0].toFixed(1)} ${h - pad} L${pts[0][0].toFixed(1)} ${h - pad} Z`;
  const bad = buckets.map((b, i) => b.limited ? `<rect x="${(pad + i * step - 3).toFixed(1)}" y="${(h - pad - (b.limited / max) * (h - pad * 2)).toFixed(1)}" width="6" height="${((b.limited / max) * (h - pad * 2)).toFixed(1)}" fill="#ff5f56" opacity=".55" rx="1"/>` : '').join('');
  return `<svg viewBox="0 0 ${w} ${h}" width="100%" height="${h}" preserveAspectRatio="none">
    <defs><linearGradient id="g1" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#c6ff3d" stop-opacity=".28"/><stop offset="100%" stop-color="#c6ff3d" stop-opacity="0"/>
    </linearGradient></defs>
    <path d="${area}" fill="url(#g1)"/><path d="${line}" fill="none" stroke="#c6ff3d" stroke-width="1.8"/>
    ${bad}</svg>`;
}

/* ---------- views ---------- */
function viewOverview() {
  const m = state.me; const st = m.stats;
  const keys = m.keys;
  const totalQuota = keys.reduce((a, k) => a + k.monthly_quota, 0);
  const usedQuota = keys.reduce((a, k) => a + k.month_hits, 0);
  return `
  <h1>Traffic, limits and keys</h1>
  <p class="lede">Every request carries an API key. Keyline resolves the tenant from that key, counts the request against a 60-second window and the month's quota, and answers with the numbers in the response headers. One key hitting its limit never touches another tenant.</p>
  <div class="grid g4" style="margin-bottom:14px">
    <div class="card stat"><div class="k">Requests · 24h</div><div class="v">${fmt(st.requests_24h)}</div><div class="s">${keys.filter((k) => !k.revoked).length} active keys</div></div>
    <div class="card stat"><div class="k">Rejected · 24h</div><div class="v">${fmt(st.limited_24h)}</div><div class="s">${st.requests_24h ? ((st.limited_24h / st.requests_24h) * 100).toFixed(1) : '0.0'}% of traffic</div></div>
    <div class="card stat"><div class="k">Median latency</div><div class="v">${st.avg_ms}<span class="dim" style="font-size:14px"> ms</span></div><div class="s">measured at the edge function</div></div>
    <div class="card stat"><div class="k">Monthly quota used</div><div class="v">${fmt(usedQuota)}</div><div class="bar ${usedQuota / totalQuota > 0.85 ? 'bad' : ''}"><i style="width:${Math.min(100, (usedQuota / Math.max(1, totalQuota)) * 100)}%"></i></div><div class="s">of ${fmt(totalQuota)} across keys</div></div>
  </div>
  <div class="grid g2">
    <div class="card"><h2>Request volume · last 24 hours</h2>${chart(state.series)}<div class="dim" style="font-size:11px;margin-top:8px">Green area: accepted requests. Red bars: requests rejected by a limit.</div></div>
    <div class="card"><h2>Recent requests</h2><div style="max-height:230px;overflow:auto">
      <table>${(state.log || []).map((r) => `<tr class="row"><td class="mono" style="font-size:11px">${new Date(r.ts).toLocaleTimeString('en-GB')}</td><td>${r.key_name}</td><td><span class="tag ${r.status === 200 ? 'ok' : 'bad'}">${r.status}</span></td><td class="right dim">${r.latency_ms}ms</td></tr>`).join('')}</table>
    </div></div>
  </div>
  <div class="card pad0" style="margin-top:14px"><table>
    <thead><tr><th>Key</th><th>Rate limit</th><th>This minute</th><th>Monthly quota</th><th>Used</th><th>Status</th></tr></thead>
    <tbody>${keys.map((k) => `<tr class="row">
      <td><strong>${k.name}</strong><div class="mono dim" style="font-size:11px">${k.prefix}…</div></td>
      <td class="mono">${k.rate_limit}/min</td>
      <td style="min-width:120px"><div class="bar ${k.minute_hits / k.rate_limit > 0.85 ? 'bad' : ''}"><i style="width:${Math.min(100, (k.minute_hits / k.rate_limit) * 100)}%"></i></div><span class="dim" style="font-size:11px">${k.minute_hits} / ${k.rate_limit}</span></td>
      <td class="mono">${fmt(k.monthly_quota)}/mo</td>
      <td style="min-width:120px"><div class="bar ${k.month_hits / k.monthly_quota > 0.85 ? 'warn' : ''}"><i style="width:${Math.min(100, (k.month_hits / k.monthly_quota) * 100)}%"></i></div><span class="dim" style="font-size:11px">${fmt(k.month_hits)} / ${fmt(k.monthly_quota)}</span></td>
      <td>${k.revoked ? '<span class="tag bad">revoked</span>' : '<span class="tag ok">active</span>'}</td>
    </tr>`).join('')}</tbody></table></div>`;
}

function viewKeys() {
  const keys = state.me.keys;
  return `
  <h1>API keys</h1>
  <p class="lede">Each key belongs to one tenant and carries its own limits. The plaintext key is shown once when it is created; the database only keeps a SHA-256 hash and a display prefix, so a leaked database cannot be replayed against the API.</p>
  <div class="card" style="margin-bottom:14px"><h2>Create a key</h2>
    <div class="row-flex">
      <div class="field" style="flex:1;min-width:180px;margin:0"><label>Name</label><input id="kName" placeholder="Billing service" /></div>
      <div class="field" style="width:150px;margin:0"><label>Rate limit / min</label><input id="kRate" type="number" value="30" min="1" /></div>
      <div class="field" style="width:170px;margin:0"><label>Monthly quota</label><input id="kQuota" type="number" value="5000" min="1" /></div>
      <button class="btn" id="createKey">Create key</button>
    </div>
    <div id="newKeyOut" style="margin-top:14px"></div>
  </div>
  <div class="card pad0"><table>
    <thead><tr><th>Key</th><th>Limits</th><th>Last used</th><th>Created</th><th></th></tr></thead>
    <tbody>${keys.map((k) => `<tr class="row">
      <td><strong>${k.name}</strong><div class="mono dim" style="font-size:11px">${k.demo_plaintext ? k.demo_plaintext : k.prefix + '…'}</div></td>
      <td class="mono">${k.rate_limit}/min · ${fmt(k.monthly_quota)}/mo</td>
      <td class="dim">${k.last_used_at ? ago(k.last_used_at) : 'never'}</td>
      <td class="dim">${new Date(k.created_at).toLocaleDateString('en-GB')}</td>
      <td class="right" style="white-space:nowrap">
        ${k.revoked ? '<span class="tag bad">revoked</span>' : `
        <button class="ghost small" data-test="${k.id}">Test</button>
        <button class="ghost small" data-rotate="${k.id}">Rotate</button>
        <button class="ghost small danger" data-revoke="${k.id}">Revoke</button>`}
      </td></tr>`).join('')}</tbody></table></div>
  <div id="testPanel" style="margin-top:14px"></div>`;
}

function testPanel(k) {
  return `<div class="card"><h2>Send a request with “${k.name}”</h2>
    <p class="muted" style="font-size:13px;margin-top:-6px">This goes through the real limiter: the counters move, the headers come back, and the log records it.</p>
    <div class="row-flex">
      <div class="field" style="flex:1;min-width:200px;margin:0"><label>text</label><input id="tText" value="Keyline enforces limits per key" /></div>
      <div class="field" style="width:150px;margin:0"><label>op</label><select id="tOp"><option>upper</option><option>lower</option><option>reverse</option><option>slug</option><option>words</option></select></div>
      <button class="btn" id="sendReq" data-keyid="${k.id}">Send</button>
    </div>
    <div id="testOut" style="margin-top:14px"></div></div>`;
}

function viewBoundary() {
  const keys = state.me.keys.filter((k) => !k.revoked && k.demo_plaintext);
  const b = state.burst;
  return `
  <h1>The boundary, exactly</h1>
  <p class="lede">A rate limit is only real if you can name the request that trips it. Pick a key, fire more requests than its limit allows in one minute, and every request is counted in order: the first N are accepted, the next ones get 429 with a <span class="mono">retry-after</span> that counts down to the end of the window.</p>
  <div class="card">
    <div class="row-flex">
      <div class="field" style="width:260px;margin:0"><label>Key</label><select id="bKey">${keys.map((k) => `<option value="${k.id}"${k.id === state.burstKey ? ' selected' : ''} data-plain="${k.demo_plaintext}">${k.name} — ${k.rate_limit}/min</option>`).join('')}</select></div>
      <div class="field" style="width:140px;margin:0"><label>Requests</label><input id="bCount" type="number" value="12" min="1" max="60" /></div>
      <button class="btn" id="runBurst">Fire</button>
      <button class="ghost" id="resetBurst">Reset counters</button>
    </div>
    ${b ? `
      <div class="hr"></div>
      <div class="grid g4" style="margin-bottom:6px">
        <div class="stat"><div class="k">Sent</div><div class="v">${b.requested}</div></div>
        <div class="stat"><div class="k">Accepted</div><div class="v" style="color:var(--acid)">${b.ok}</div></div>
        <div class="stat"><div class="k">Rejected</div><div class="v" style="color:var(--danger)">${b.limited}</div></div>
        <div class="stat"><div class="k">Limit for this key</div><div class="v">${b.limit}<span class="dim" style="font-size:13px">/min</span></div></div>
      </div>
      <div class="burst">${b.results.map((s, i) => `<span class="s${s}" title="request ${i + 1} → ${s}">${i + 1}</span>`).join('')}</div>
      <div class="code">${b.trace}</div>` : '<div class="hr"></div><div class="muted" style="font-size:13px">Nothing fired yet.</div>'}
  </div>`;
}

function viewApi() {
  const k = state.me.keys[0] || {};
  const key = k.demo_plaintext || 'kl_live_your_key';
  return `
  <div class="docs">
  <h1>API reference</h1>
  <p class="lede">Two surfaces: the metered API your customers call with an API key, and the console API this dashboard uses. All responses are JSON. Every metered response carries the counters in headers.</p>
  <div class="card"><h2>Authentication</h2>
  <p>Send the key as a bearer token. Keys look like <span class="mono">kl_live_…</span>; the server looks them up by SHA-256 hash, so the plaintext never sits in the database.</p>
  <div class="code">curl https://keyline.vercel.app/api/v1/ping \\
  -H "authorization: Bearer ${key}"</div>
  <h3>Response headers</h3>
  <table><tbody>
    <tr><td>x-ratelimit-limit</td><td>requests allowed in the current 60-second window</td></tr>
    <tr><td>x-ratelimit-remaining</td><td>requests left in this window</td></tr>
    <tr><td>x-ratelimit-reset</td><td>unix seconds when the window rolls over</td></tr>
    <tr><td>x-quota-limit / x-quota-remaining</td><td>the month's allowance for this key</td></tr>
    <tr><td>x-quota-reset</td><td>first day of the next month</td></tr>
    <tr><td>retry-after</td><td>on a 429, seconds until the window resets</td></tr>
  </tbody></table>
  <h3>Endpoints</h3>
  <table><tbody>
    <tr><td><span class="method">GET</span>/api/v1/ping</td><td>identity + current counters for the calling key</td></tr>
    <tr><td><span class="method post">POST</span>/api/v1/transform</td><td>the metered work: <span class="mono">{"text":"...","op":"upper|lower|reverse|slug|words"}</span></td></tr>
    <tr><td><span class="method">GET</span>/api/v1/usage</td><td>counters only, still metered</td></tr>
    <tr><td><span class="method post">POST</span>/api/admin/demo</td><td>returns a session for the demo workspace</td></tr>
    <tr><td><span class="method post">POST</span>/api/admin/signup</td><td><span class="mono">{"name","email"}</span> → tenant, session, first key</td></tr>
    <tr><td><span class="method">GET</span>/api/admin/me</td><td>keys, live counters, stats, recent log</td></tr>
    <tr><td><span class="method post">POST</span>/api/admin/keys</td><td><span class="mono">{"name","rate_limit","monthly_quota"}</span></td></tr>
    <tr><td><span class="method patch">PATCH</span>/api/admin/keys/:id/limits</td><td>change a key's limits without rotating it</td></tr>
    <tr><td><span class="method post">POST</span>/api/admin/keys/:id/rotate</td><td>revoke this key and issue a replacement</td></tr>
    <tr><td><span class="method post">POST</span>/api/admin/keys/:id/revoke</td><td>kill the key immediately</td></tr>
    <tr><td><span class="method post">POST</span>/api/admin/keys/:id/burst</td><td>fire N metered requests against a key, in order</td></tr>
    <tr><td><span class="method">GET</span>/api/admin/series</td><td>hourly accepted/rejected counts, 24h</td></tr>
  </tbody></table>
  <h3>Errors</h3>
  <table><tbody>
    <tr><td>401 invalid_key / key_revoked</td><td>no such key, or the key was revoked</td></tr>
    <tr><td>429 rate_limited</td><td>over the per-minute limit; <span class="mono">retry-after</span> is set</td></tr>
    <tr><td>429 quota_exceeded</td><td>the month's allowance for this key is spent</td></tr>
    <tr><td>400 invalid_request</td><td>missing or bad body</td></tr>
  </tbody></table>
  <h3>What is actually enforced</h3>
  <p>The window counter is one statement: <span class="mono">insert … on conflict (key_id, window_start) do update set hits = hits + 1 returning hits</span>. Two requests arriving at the same millisecond still get distinct counts, because the increment happens in the row lock, not in application memory. A rate-limited request does not spend quota: the quota counter is only incremented for requests that pass the window check.</p>
  </div></div>`;
}

/* ---------- render ---------- */
function render() {
  const v = state.view;
  $('#crumbs').textContent = { overview: 'Overview', keys: 'API keys', boundary: 'Boundary test', api: 'API reference' }[v];
  document.querySelectorAll('.nav-item').forEach((b) => b.classList.toggle('is-active', b.dataset.view === v));
  $('#wsName').textContent = state.me.tenant.name;
  $('#wsPlan').textContent = state.me.tenant.plan + ' plan';
  $('#view').innerHTML = v === 'overview' ? viewOverview() : v === 'keys' ? viewKeys() : v === 'boundary' ? viewBoundary() : viewApi();
  wire();
}

function wire() {
  const v = state.view;
  if (v === 'keys') {
    $('#createKey').onclick = async () => {
      const name = $('#kName').value || 'Untitled key';
      const r = await api('/api/admin/keys', { method: 'POST', body: JSON.stringify({ name, rate_limit: +$('#kRate').value, monthly_quota: +$('#kQuota').value }) });
      if (r.status !== 201) return toast(r.body.message || 'Could not create the key');
      $('#newKeyOut').innerHTML = `<div class="code">Key created — copy it now, it is not stored in plaintext:\n\n<span class="k">${r.body.api_key}</span></div>`;
      await refresh(); render(); toast('Key created');
    };
    document.querySelectorAll('[data-revoke]').forEach((b) => (b.onclick = async () => {
      await api('/api/admin/keys/' + b.dataset.revoke + '/revoke', { method: 'POST' });
      await refresh(); render(); toast('Key revoked');
    }));
    document.querySelectorAll('[data-rotate]').forEach((b) => (b.onclick = async () => {
      const r = await api('/api/admin/keys/' + b.dataset.rotate + '/rotate', { method: 'POST' });
      if (r.status !== 201) return toast('Rotate failed');
      await refresh(); render();
      $('#newKeyOut').innerHTML = `<div class="code">Rotated. Old key is dead; this one replaces it:\n\n<span class="k">${r.body.api_key}</span></div>`;
      toast('Key rotated');
    }));
    document.querySelectorAll('[data-test]').forEach((b) => (b.onclick = () => {
      const k = state.me.keys.find((x) => x.id === b.dataset.test);
      $('#testPanel').innerHTML = testPanel(k);
      const send = $('#sendReq');
      send.onclick = async () => {
        const plain = k.demo_plaintext || prompt('Paste the key you saved when you created it');
        if (!plain) return;
        const res = await fetch('/api/v1/transform', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + plain }, body: JSON.stringify({ text: $('#tText').value, op: $('#tOp').value }) });
        const body = await res.json();
        const hdrs = ['x-ratelimit-limit', 'x-ratelimit-remaining', 'x-quota-remaining', 'retry-after'].map((h) => `${h}: ${res.headers.get(h) ?? '—'}`).join('\n');
        $('#testOut').innerHTML = `<div class="code"><span class="k">HTTP ${res.status}</span>\n${hdrs}\n\n${JSON.stringify(body, null, 2)}</div>`;
        await refresh();
      };
    }));
  }
  if (v === 'boundary') {
    $('#runBurst').onclick = async () => {
      const sel = $('#bKey'); const opt = sel.options[sel.selectedIndex];
      const k = state.me.keys.find((x) => x.id === sel.value);
      const count = Math.min(60, Math.max(1, +$('#bCount').value || 12));
      const r = await api('/api/admin/keys/' + sel.value + '/burst', { method: 'POST', body: JSON.stringify({ count, api_key: opt.dataset.plain }) });
      if (r.status !== 200) return toast(r.body.message || 'Burst failed');
      const results = r.body.results;
      const firstReject = results.indexOf(429);
      const trace = [
        `key: ${k.name}  limit: ${k.rate_limit}/min`,
        `fired: ${results.length} requests, sequentially, against the real limiter`,
        firstReject === -1
          ? `no rejection: ${results.length} <= ${k.rate_limit}`
          : `request #${firstReject + 1} is the first 429 (limit ${k.rate_limit}, window had ${firstReject} before it)`,
        `accepted ${r.body.ok} · rejected ${r.body.limited}`,
      ].join('\n');
      state.burstKey = sel.value;
      state.burst = { ...r.body, limit: k.rate_limit, trace };
      render();
      await refresh();
    };
    $('#resetBurst').onclick = async () => {
      const r = await api('/api/admin/reset', { method: 'POST' });
      state.burst = null; await refresh(); render(); toast(r.status === 200 ? 'Counters cleared' : 'Reset is demo-only');
    };
  }
}

/* ---------- boot ---------- */
async function boot() {
  $('#footHost').textContent = location.host;
  if (!state.session) state.session = localStorage.getItem('keyline_session');
  if (!state.session) {
    const r = await api('/api/admin/demo', { method: 'POST' });
    if (r.status !== 200) { $('#view').innerHTML = '<div class="card">Could not open the demo workspace: ' + (r.body.message || r.status) + '</div>'; return; }
    state.session = r.body.session; localStorage.setItem('keyline_session', state.session);
  }
  await refresh();
  render();
  document.querySelectorAll('.nav-item').forEach((b) => (b.onclick = () => { state.view = b.dataset.view; render(); }));
  $('#resetBtn').onclick = async () => { const r = await api('/api/admin/reset', { method: 'POST' }); await refresh(); render(); toast(r.status === 200 ? 'Usage counters cleared' : 'Demo workspace only'); };
}
boot();
