// Home Net Watch dashboard. Plain JS, no build step.

const view = document.getElementById('view');
const statusEl = document.getElementById('status');
const downtimeEl = document.getElementById('downtime');

// Light up a form's Save button while it holds edits that haven't been saved. Delegated on the view
// container so it keeps working across every re-render. Compares each field to its rendered value, so
// typing a change back to the original clears the highlight again.
function fieldEdited(f) {
  if (f.type === 'checkbox' || f.type === 'radio') return f.checked !== f.defaultChecked;
  if (f.tagName === 'SELECT') return [...f.options].some((o) => o.selected !== o.defaultSelected);
  return f.value !== f.defaultValue;
}
function refreshSaveButton(target) {
  const form = target.closest?.('form');
  if (!form) return;
  const btn = [...form.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Save');
  if (!btn) return;
  btn.classList.toggle('dirty', [...form.querySelectorAll('input, select, textarea')].some(fieldEdited));
}
view.addEventListener('input', (e) => refreshSaveButton(e.target));
view.addEventListener('change', (e) => refreshSaveButton(e.target));

// Opened from the phone or PC over the home network (https): offer a way to sign out.
if (location.protocol === 'https:') {
  const out = document.createElement('button');
  out.className = 'link signout';
  out.textContent = 'Sign out';
  out.addEventListener('click', async () => {
    await fetch('/api/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => {});
    location.replace('/login.html');
  });
  document.querySelector('header.top').append(out);
}
let liveTimer = null;
/** Where Home Net Watch runs: "the Pi" or "this PC" (set from /api/status). */
let where = 'this PC';
let onPi = false;
let showHidden = false;
let networkFilter = 'all';
/** Order of the Wi-Fi network sections (from data/config.json via /api/status). */
let NETWORK_ORDER = ['Wired'];
const NO_NETWORK = 'Network not known yet';

// ---------- helpers ----------

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts });
  if (res.status === 401) {
    location.replace('/login.html');
    throw new Error('Signed out');
  }
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  return res.json();
}

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
const shortDay = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });

function time(ts) { return timeFmt.format(new Date(ts)); }

function when(ts) {
  const d = new Date(ts);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  return d >= today ? time(ts) : `${shortDay.format(d)}, ${time(ts)}`;
}

function ago(ts) {
  if (!ts) return 'never';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} hr ago`;
  return `${Math.floor(s / 86400)} days ago`;
}

const OUTAGE_TEXT = {
  power: 'the Pi was off or restarting (unplugged, power cut, or shut down)',
  app: 'Home Net Watch was stopped on the Pi',
  network: "the Pi's network cable was unplugged",
};

function span(from, to) {
  const min = Math.max(1, Math.round((to - from) / 60_000));
  const len = min < 60 ? `${min} min` : min < 1440 ? `${Math.floor(min / 60)} hr ${min % 60} min` : `${Math.round(min / 144) / 10} days`;
  const sameDay = new Date(from).toDateString() === new Date(to).toDateString();
  return `${when(from)} to ${sameDay ? time(to) : when(to)} (${len})`;
}

function outageLine(o) {
  return `${esc(span(o.from, o.to))}: ${esc(OUTAGE_TEXT[o.kind] ?? 'Home Net Watch was not running')}`;
}

/** Warning above every page for downtime nobody has acknowledged yet. */
function showDowntime(d) {
  const fresh = d ? d.outages.filter((o) => o.to > d.seenAt) : [];
  downtimeEl.hidden = !fresh.length;
  if (!fresh.length) { downtimeEl.innerHTML = ''; return; }
  downtimeEl.innerHTML = `
    <div class="notice bad" role="alert">
      <div><strong>Home Net Watch was off.</strong> Nothing was filtered or logged during:
        <ul>${fresh.slice(0, 5).map((o) => `<li>${outageLine(o)}</li>`).join('')}</ul>
        ${fresh.length > 5 ? `<span class="small">And ${fresh.length - 5} more. See <a href="#/setup">Setup</a>.</span>` : ''}</div>
      <button id="downtime-ok">Got it</button>
    </div>`;
  document.getElementById('downtime-ok').addEventListener('click', async () => {
    await api('/api/downtime/seen', { method: 'POST' });
    showDowntime({ ...d, seenAt: Infinity });
  });
}

function isoDate(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function deviceName(d) {
  return d.label || null;
}

function deviceSubtitle(d) {
  const parts = [];
  if (d.network) parts.push(`On ${d.network}${d.networkActive ? '' : ' (last seen)'}`);
  if (d.ip) parts.push(d.ip);
  if (d.mac) parts.push(d.privateAddress ? `${d.mac} (private address, likely a phone or tablet)` : d.mac);
  return parts.join(' · ');
}

function chip(name, { isApp, category } = {}) {
  const cls = ['chip', isApp ? 'app' : '', category ? `cat-${category}` : ''].join(' ');
  return `<span class="${cls}">${esc(name)}</span>`;
}

function deviceLink(key, label, ip) {
  const shown = label || (key.startsWith('ip:') ? key.slice(3) : ip || key);
  return `<a href="#/device/${encodeURIComponent(key)}">${esc(shown)}</a>`;
}

/** In-page dialog for naming a device (browser pop-ups are blocked in some embedded browsers). */
function renameDevice(key, current, hint) {
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'modal-backdrop';
    wrap.innerHTML = `
      <form class="modal" role="dialog" aria-modal="true" aria-labelledby="renameTitle">
        <h2 id="renameTitle" style="margin-top:0">Name this device</h2>
        ${hint ? `<p class="small">${esc(hint)}</p>` : ''}
        <input type="text" id="renameInput" maxlength="60" placeholder="e.g. Alex's tablet" value="${esc(current ?? '')}" style="width:100%">
        <div class="row" style="margin-top:14px; justify-content:flex-end">
          ${current ? '<button type="button" class="link" data-clear>Remove name</button><span class="spacer"></span>' : ''}
          <button type="button" data-cancel>Cancel</button>
          <button type="submit" class="primary">Save</button>
        </div>
        <p class="small" id="renameError" style="color:var(--bad)" hidden></p>
      </form>`;
    document.body.appendChild(wrap);
    const input = wrap.querySelector('#renameInput');
    input.focus();
    input.select();
    const close = (changed) => { wrap.remove(); document.removeEventListener('keydown', onKey); resolve(changed); };
    const onKey = (e) => { if (e.key === 'Escape') close(false); };
    document.addEventListener('keydown', onKey);
    const save = async (label) => {
      try {
        await api(`/api/devices/${encodeURIComponent(key)}`, { method: 'PATCH', body: JSON.stringify({ label }) });
        close(true);
      } catch (err) {
        const el = wrap.querySelector('#renameError');
        el.hidden = false;
        el.textContent = `Couldn't save: ${err.message}`;
      }
    };
    wrap.querySelector('form').addEventListener('submit', (e) => { e.preventDefault(); save(input.value); });
    wrap.querySelector('[data-cancel]').addEventListener('click', () => close(false));
    wrap.querySelector('[data-clear]')?.addEventListener('click', () => save(null));
    wrap.addEventListener('click', (e) => { if (e.target === wrap) close(false); });
  });
}

// ---------- status ----------

async function refreshStatus() {
  try {
    const s = await api('/api/status');
    onPi = !!s.platform && s.platform !== 'win32';
    where = onPi ? 'the Pi' : 'this PC';
    NETWORK_ORDER = [...(Array.isArray(s.networkOrder) ? s.networkOrder : []), 'Wired'];
    showDowntime(s.downtime);
    statusEl.className = 'status';
    if (!s.dnsListening) {
      statusEl.classList.add('down');
      statusEl.textContent = 'Not logging';
      statusEl.title = s.dnsError ?? '';
    } else if (!s.lastLookupAt || Date.now() - s.lastLookupAt > 10 * 60_000) {
      statusEl.classList.add('idle');
      statusEl.textContent = 'Running, no recent activity';
      statusEl.title = 'No device has sent a lookup here in the last 10 minutes.';
    } else {
      statusEl.classList.add('ok');
      statusEl.textContent = `Logging · ${s.devicesToday} devices today`;
      statusEl.title = `${s.lookupsToday.toLocaleString()} lookups today`;
    }
    return s;
  } catch {
    statusEl.className = 'status down';
    statusEl.textContent = 'App not running';
    return null;
  }
}

// ---------- views ----------

async function devicesView() {
  const [{ devices }, status] = await Promise.all([api('/api/devices'), refreshStatus()]);
  // Which devices can be suspended (internet cut), and which currently are.
  let shaperAvail = false; const suspendedSet = new Set();
  try {
    const sh = await api('/api/shaper');
    if (sh.available) { shaperAvail = true; for (const [k, v] of Object.entries(sh.settings.devices)) if (v.suspended) suspendedSet.add(k); }
  } catch { /* shaper not available here */ }
  for (const d of devices) {
    d.suspended = suspendedSet.has(d.key);
    d.suspendable = shaperAvail && d.key !== 'this-pc' && !String(d.key).startsWith('ip:') && !!d.mac;
  }
  const netOf = (d) => d.network || NO_NETWORK;
  const networks = [...new Set(devices.filter((d) => showHidden || !d.hidden).map(netOf))]
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  if (networkFilter !== 'all' && !networks.includes(networkFilter)) networkFilter = 'all';
  const visible = devices.filter((d) => (showHidden || !d.hidden) && (networkFilter === 'all' || netOf(d) === networkFilter));
  const hiddenCount = devices.filter((d) => d.hidden).length;
  const startToday = new Date().setHours(0, 0, 0, 0);
  visible.sort((a, b) => isActive(b) - isActive(a) || (b.lastSeen >= startToday) - (a.lastSeen >= startToday) || !!b.label - !!a.label || b.lastSeen - a.lastSeen);
  // Devices busy right now get their own section at the top; the network sections list the rest.
  const active = visible.filter(isActive);
  const activeCount = active.length;
  const groups = [
    ...(active.length ? [['Active now', active, true]] : []),
    ...networks
      .filter((n) => networkFilter === 'all' || n === networkFilter)
      .map((n) => [n, visible.filter((d) => netOf(d) === n && !isActive(d)), false]),
  ].filter(([, list]) => list.length);
  const routerHint = status?.router && !status.router.configured && devices.some((d) => !d.network)
    ? `<p class="small">To see which Wi-Fi network each device is on, save the router password (see <a href="#/setup">Setup</a>).</p>` : '';

  const notice = !status?.dnsListening
    ? `<div class="notice bad">The logger isn't running, so nothing new is being recorded. ${esc(status?.dnsError ?? '')}</div>`
    : devices.filter((d) => d.key !== 'this-pc').length === 0
      ? `<div class="notice">No other devices have shown up yet. Finish the <a href="#/setup">setup steps</a> so the router sends the house's lookups here.</div>`
      : '';

  const newCount = devices.filter((d) => d.isNew).length;
  const newNotice = newCount ? `<div class="notice new-notice"><strong>${newCount} new device${newCount === 1 ? '' : 's'} joined.</strong>
    If one of them is a kid's phone that changed its address (after "Forget network," for example), it is not under that
    child's limits yet. Open it to name it and set it up. For a guest, press Got it.</div>` : '';

  view.innerHTML = `
    <h1>Devices</h1>
    <p class="sub">Every device that has looked something up through ${where}. Give each one a name so you know whose it is.</p>
    ${notice}
    ${newNotice}
    <div class="row" style="margin-bottom:14px">
      <div class="seg" role="group" aria-label="Filter by Wi-Fi network">
        <button data-net="all" class="${networkFilter === 'all' ? 'on' : ''}">All networks</button>
        ${networks.map((n) => `<button data-net="${esc(n)}" class="${networkFilter === n ? 'on' : ''}">${esc(n)}</button>`).join('')}
      </div>
      <span class="spacer"></span>
      ${activeCount ? `<span class="small"><span class="live-dot"></span>${activeCount} active now</span>` : ''}
      <span class="small">${visible.length} shown</span>
      ${hiddenCount ? `<label class="toggle"><input type="checkbox" id="showHidden" ${showHidden ? 'checked' : ''}> Show ${hiddenCount} hidden</label>` : ''}
    </div>
    ${routerHint}
    ${groups.length ? groups.map(([n, list, isActiveGroup]) => `
      <h2 class="net-head${isActiveGroup ? ' active-head' : ''}">${isActiveGroup ? '<span class="live-dot"></span>' : ''}${esc(n)} <span class="small">${list.length} device${list.length === 1 ? '' : 's'}${isActiveGroup ? ' · looked something up in the last 5 minutes' : ''}</span></h2>
      <div class="grid">${list.map(deviceCard).join('')}</div>`).join('') : '<div class="panel empty">Nothing here yet.</div>'}
  `;
  view.querySelector('#showHidden')?.addEventListener('change', (e) => { showHidden = e.target.checked; devicesView(); });
  view.querySelectorAll('[data-net]').forEach((b) => b.addEventListener('click', () => { networkFilter = b.dataset.net; devicesView(); }));
  view.querySelectorAll('[data-rename]').forEach((b) => b.addEventListener('click', async () => {
    const d = devices.find((x) => x.key === b.dataset.rename);
    if (await renameDevice(d.key, d.label ?? d.routerName, d.routerName ? `The router calls it "${d.routerName}".` : '')) devicesView();
  }));
  view.querySelectorAll('[data-known]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    await api(`/api/devices/${encodeURIComponent(b.dataset.known)}/known`, { method: 'POST' });
    devicesView();
  }));
  view.querySelectorAll('[data-ack]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    await api(`/api/devices/${encodeURIComponent(b.dataset.ack)}/ack-blocked`, { method: 'POST' });
    devicesView();
  }));
  view.querySelectorAll('[data-hide]').forEach((b) => b.addEventListener('click', async () => {
    const d = devices.find((x) => x.key === b.dataset.hide);
    await api(`/api/devices/${encodeURIComponent(d.key)}`, { method: 'PATCH', body: JSON.stringify({ hidden: !d.hidden }) });
    devicesView();
  }));
  view.querySelectorAll('[data-link]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    await api(`/api/devices/${encodeURIComponent(b.dataset.link)}/link`, { method: 'POST', body: JSON.stringify({ to: b.dataset.to }) });
    devicesView();
  }));
  view.querySelectorAll('[data-suspend]').forEach((b) => b.addEventListener('click', async () => {
    const on = b.dataset.on === '1';
    b.disabled = true; b.textContent = on ? 'Resuming…' : 'Suspending…';
    await api(`/api/devices/${encodeURIComponent(b.dataset.suspend)}/shaper`, { method: 'PUT', body: JSON.stringify({ suspended: !on }) });
    devicesView();
  }));
  // Keep "Active now" current while this page is open (paused while a dialog is up).
  clearInterval(liveTimer);
  liveTimer = setInterval(() => {
    if (location.hash !== '' && location.hash !== '#/') return clearInterval(liveTimer);
    if (!document.querySelector('.modal-backdrop')) devicesView().catch(() => {});
  }, 30_000);
}

/** A device counts as active if it looked something up in the last 5 minutes. */
const ACTIVE_MS = 5 * 60_000;
const isActive = (d) => Date.now() - d.lastSeen < ACTIVE_MS;

function rank(network) {
  const i = NETWORK_ORDER.indexOf(network);
  return i >= 0 ? i : network === NO_NETWORK ? 99 : 50;
}

function deviceCard(d) {
  const name = deviceName(d);
  const shown = name ?? d.routerName;
  return `
    <div class="card${d.suspended ? ' suspended' : d.blockedNew ? ' flagged' : d.isNew ? ' newdev' : isActive(d) ? ' active' : ''}">
      <div class="row">
        <a class="name ${name ? '' : 'unnamed'}" href="#/device/${encodeURIComponent(d.key)}">${esc(shown ?? 'Unnamed device')}</a>
        ${!name && d.routerName ? '<span class="small">(router name)</span>' : ''}
        ${d.suspended ? '<span class="suspend-tag" title="Internet is cut off for this device">⏸ Internet paused</span>' : ''}
        ${isActive(d) && !d.suspended ? '<span class="live-tag"><span class="live-dot"></span>Active now</span>' : ''}
        ${d.blockedNew ? `<span class="flag-tag" title="Tried to open a blocked site today">⚠ Tried a blocked site</span>` : ''}
        ${d.isNew ? `<span class="new-tag" title="Joined recently and not named yet">New device</span>
          <button class="ack-btn" data-known="${esc(d.key)}" title="Stop flagging this device without naming it (e.g. a guest's phone)">Got it</button>` : ''}
        ${d.approvedOnly ? `<span class="approved-tag" title="Only approved sites work on this device">Approved sites only</span>` : ''}
      </div>
      ${!name && d.matches?.length ? `<div class="match-suggest">Same device as:
        ${d.matches.map((m) => `<button class="match-btn" data-link="${esc(d.key)}" data-to="${esc(m.key)}">${esc(m.label)}</button>`).join('')}
        <button class="match-btn ghost" data-known="${esc(d.key)}" title="It's a different device — stop suggesting">It's new</button></div>` : ''}
      ${d.blockedNew && d.blockedSites?.length ? `<div class="flag-sites">Blocked today: ${d.blockedSites.map(esc).join(', ')}${d.blockedToday > d.blockedSites.length ? ' …' : ''}
        <button class="ack-btn" data-ack="${esc(d.key)}" title="Turn this card back to normal. It turns red again if there's a new attempt.">Got it</button></div>` : ''}
      <div class="meta">Last active ${ago(d.lastSeen)}${d.hidden ? ' · hidden' : ''}<br>${esc(deviceSubtitle(d))}</div>
      <div class="chips">
        ${d.top.length ? d.top.map((t) => chip(t.name, t)).join('') : '<span class="small">Nothing today</span>'}
        ${d.blockedToday ? `<span class="chip flag">${d.blockedToday} blocked today</span>` : ''}
      </div>
      <div class="actions">
        <button data-rename="${esc(d.key)}">${name ? 'Rename' : 'Name it'}</button>
        <button class="link" data-hide="${esc(d.key)}" title="Hide devices you don't care about, like smart plugs">${d.hidden ? 'Unhide' : 'Hide'}</button>
      </div>
    </div>`;
}

/** Last 30 days as a calendar: darker = more activity, red dot = tried a blocked site. */
function calendarHtml(days, linkFor, selected) {
  const byDate = new Map((days ?? []).map((d) => [d.date, d]));
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const start = new Date(today); start.setDate(start.getDate() - 29);
  const max = Math.max(1, ...[...byDate.values()].map((d) => d.lookups));
  const cells = ['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((w) => `<div class="cal-head">${w}</div>`);
  for (let i = 0; i < start.getDay(); i++) cells.push('<div></div>');
  let active = 0;
  let blockedDays = 0;
  for (const dt = new Date(start); dt <= today; dt.setDate(dt.getDate() + 1)) {
    const iso = isoDate(dt);
    const d = byDate.get(iso);
    if (d?.lookups) active++;
    if (d?.blocked) blockedDays++;
    const lvl = !d ? 'none' : d.lookups ? `l${Math.max(1, Math.ceil((d.lookups / max) * 4))}` : 'bgonly';
    const label = `${dayFmt.format(dt)}: ${!d ? 'not active'
      : d.lookups ? `${d.lookups.toLocaleString()} lookups` : 'only automatic background lookups'}${d?.blocked ? `, ${d.blocked} blocked` : ''}`;
    const num = dt.getDate() === 1 || dt.getTime() === start.getTime() ? `${shortDay.format(dt)}` : dt.getDate();
    cells.push(`<a class="cal-day ${lvl}${d?.blocked ? ' blocked' : ''}${iso === selected ? ' sel' : ''}" href="${linkFor(dt)}" title="${esc(label)}" aria-label="${esc(label)}">${num}</a>`);
  }
  return `
    <div class="panel">
      <div class="row"><strong>Last 30 days</strong><span class="spacer"></span>
        <span class="small">Active ${active} of 30 days${blockedDays ? ` · <span style="color:var(--bad)">blocked sites on ${blockedDays} day${blockedDays === 1 ? '' : 's'}</span>` : ''}</span></div>
      <div class="cal">${cells.join('')}</div>
      <p class="small" style="margin-bottom:0">Darker green = more activity. <span class="cal-key-dot"></span> = tried a blocked site. Dashed = only automatic background lookups. Tap a day to see it.</p>
    </div>`;
}

async function deviceView(key, params) {
  const date = params.get('date') || isoDate(new Date());
  const bg = params.get('background') === '1';
  const data = await api(`/api/devices/${encodeURIComponent(key)}/activity?date=${date}&background=${bg ? 1 : 0}`);
  const d = data.device;
  // Whether this device can be cut off the internet, and whether it currently is (from the shaper).
  let suspendable = false, suspended = false;
  try {
    const sh = await api('/api/shaper');
    if (sh.available) { suspended = !!sh.settings.devices[key]?.suspended; suspendable = key !== 'this-pc' && !String(key).startsWith('ip:') && !!d.mac; }
  } catch { /* shaper not available here */ }
  // Device list (for the "same device as…" linker and the study-lock group) and the household study lock.
  let allDevices = [], slData = null;
  try { allDevices = (await api('/api/devices')).devices; } catch { /* ignore */ }
  try { slData = await api('/api/studylock'); } catch { /* ignore */ }
  // Which device you're viewing from right now, so the study-lock list can mark "(this device)".
  let viewerKey = null;
  try { viewerKey = (await api('/api/whoami')).key; } catch { /* ignore */ }
  const named = allDevices.filter((x) => x.label && !x.hidden && x.key !== key);
  const lockDevices = allDevices
    .filter((x) => (!x.hidden || x.label) && x.key !== 'this-pc' && !String(x.key).startsWith('ip:'))
    .map((x) => ({ key: x.key, name: x.label ?? x.routerName ?? x.key }));
  const slDevName = (k) => lockDevices.find((x) => x.key === k)?.name ?? allDevices.find((x) => x.key === k)?.label ?? 'a device';
  const identityHtml = `
    ${!d.label && d.matches?.length ? `<div class="panel match-panel" style="margin:12px 0">
      <strong>Is this one of your devices?</strong>
      <p class="sub">It reports the same name as these (identical model). Tap the right one to give it that name and history:</p>
      <div class="match-suggest">${d.matches.map((m) => `<button class="match-btn" data-link2="${esc(m.key)}">${esc(m.label)}</button>`).join('')}
        <button class="match-btn ghost" id="itsNew" title="A different device — stop suggesting">It's new</button></div></div>` : ''}
    ${d.aliases?.length ? `<p class="sub">Also recognized at ${d.aliases.length} other address${d.aliases.length > 1 ? 'es' : ''} it has used (rotated Wi-Fi). <button class="link" id="unlinkAll">Separate them</button></p>` : ''}
    ${d.label && named.length ? `<details class="rule-sites" style="margin:10px 0"><summary>Same as another device?</summary>
      <div class="row" style="margin-top:8px"><label>This device is really: <select id="linkTo"><option value="">—</option>${named.map((n) => `<option value="${esc(n.key)}">${esc(n.label)}</option>`).join('')}</select></label>
        <button id="linkBtn">Merge into it</button></div>
      <p class="small">Use this only if this is truly the same physical device — its history and rules will join that one.</p></details>` : ''}`;
  const day = new Date(data.from);
  const prev = new Date(day); prev.setDate(prev.getDate() - 1);
  const next = new Date(day); next.setDate(next.getDate() + 1);
  const isToday = isoDate(day) === isoDate(new Date());
  const max = Math.max(1, ...data.hours);
  const link = (dt, b = bg) => `#/device/${encodeURIComponent(key)}?date=${isoDate(dt)}${b ? '&background=1' : ''}`;

  view.innerHTML = `
    <p class="small"><a href="#/">← All devices</a></p>
    <div class="row">
      <h1>${esc(d.label ?? d.routerName ?? 'Unnamed device')}</h1>
      <button id="rename">${d.label ? 'Rename' : 'Name it'}</button>
      ${suspendable ? `<button id="suspend" class="${suspended ? 'primary' : 'danger'}" data-on="${suspended ? 1 : 0}" title="${suspended ? 'Turn this device\'s internet back on' : 'Cut this device off the internet until you resume it'}">${suspended ? 'Resume internet' : 'Suspend internet'}</button>` : ''}
    </div>
    ${suspended ? '<p class="sub" style="color:var(--warn);margin-top:-6px">⏸ Internet is paused for this device.</p>' : ''}
    <p class="sub">${esc(deviceSubtitle(d))} · first seen ${when(d.firstSeen)}</p>
    ${identityHtml}

    ${approvedHtml(data.approved, data.notApproved)}
    ${scriptureStudyHtml(data.study, slData, key, lockDevices, slDevName, isToday, viewerKey)}
    ${limitsHtml(data.limits, isToday)}

    ${calendarHtml(data.days, (dt) => link(dt), isoDate(day))}

    <div class="row" style="margin-bottom:16px">
      <a class="btn" href="${link(prev)}">← Previous day</a>
      <input type="date" id="date" value="${isoDate(day)}" max="${isoDate(new Date())}">
      ${isToday ? '' : `<a class="btn" href="${link(next)}">Next day →</a>`}
      <strong>${dayFmt.format(day)}</strong>
      <span class="spacer"></span>
      <label class="toggle" title="Updates, ads, trackers and other lookups the device makes on its own">
        <input type="checkbox" id="bg" ${bg ? 'checked' : ''}> Include background lookups
      </label>
    </div>

    <div class="panel">
      <div class="row"><strong>Activity by hour</strong><span class="spacer"></span><span class="small">${data.total.toLocaleString()} lookups</span></div>
      <div class="hours" style="margin-top:12px">${data.hours.map((n, h) => `<div class="${n ? '' : 'zero'}" style="height:${(n / max) * 100}%" title="${hourLabel(h)}: ${n} lookups"></div>`).join('')}</div>
      <div class="hour-labels">${data.hours.map((_, h) => `<span>${h % 3 === 0 ? hourLabel(h) : ''}</span>`).join('')}</div>
    </div>

    ${data.blocked.length ? `
      <div class="row" style="align-items:baseline"><h2>Blocked attempts</h2>
        ${data.blockedNew ? `<span class="small" style="color:var(--bad)">${data.blockedNew} new today</span>
          <button class="ack-btn" id="ack" title="Turn this device's card back to normal. It turns red again if there's a new attempt.">Got it</button>` : ''}</div>
      <div class="panel" style="padding:4px 6px"><table>
        <thead><tr><th>Site or app</th><th>First try</th><th>Last try</th><th class="num">Tries</th></tr></thead>
        <tbody>${data.blocked.map((b) => `
          <tr><td><span class="chip flag">${esc(b.name)}</span></td><td class="time">${time(b.first)}</td><td class="time">${time(b.last)}</td><td class="num">${b.attempts}</td></tr>`).join('')}
        </tbody></table></div>` : ''}
    ${data.total === 0 ? '<div class="panel empty" style="margin-top:18px">No activity recorded on this day.</div>' : `
    <div class="two">
      <div>
        <h2>Timeline</h2>
        <p class="small">Times are approximate. Each row means the device was using that site or app around then.</p>
        <div class="panel" style="padding:4px 6px">
          <table>
            <tbody>${data.sessions.slice(0, 400).map((s) => `
              <tr>
                <td class="time">${time(s.start)}${s.end - s.start > 60_000 ? ` – ${time(s.end)}` : ''}</td>
                <td>${chip(s.name, { isApp: s.isApp, category: categoryFor(data.sites, s.name) })}</td>
              </tr>`).join('')}
            </tbody>
          </table>
          ${data.sessions.length > 400 ? `<p class="small" style="padding:8px">Showing the latest 400 of ${data.sessions.length}.</p>` : ''}
        </div>
      </div>
      <div>
        <h2>Sites and apps</h2>
        <p class="small">Most used first. Click a row to see the exact addresses.</p>
        <div class="panel" style="padding:4px 6px">
          <table>
            <thead><tr><th>Site or app</th><th>First</th><th>Last</th><th class="num">Lookups</th><th></th></tr></thead>
            <tbody>${data.sites.map((s, i) => `
              <tr data-site="${i}" style="cursor:pointer">
                <td>${chip(s.name, s)}<div class="domains" hidden>${s.domains.map(esc).join('<br>')}</div></td>
                <td class="time">${time(s.first)}</td>
                <td class="time">${time(s.last)}</td>
                <td class="num">${s.lookups}</td>
                <td class="num"><a class="small" data-noexpand href="${blockLink(s.isApp ? 'app' : 'domain', s.name, key)}" title="Block this for ${esc(d.label ?? 'this device')}">Block</a></td>
              </tr>`).join('')}
            </tbody>
          </table>
        </div>
      </div>
    </div>`}
  `;
  view.querySelector('#ack')?.addEventListener('click', async (e) => {
    e.target.disabled = true;
    await api(`/api/devices/${encodeURIComponent(key)}/ack-blocked`, { method: 'POST' });
    deviceView(key, params);
  });
  const setApproved = async (body, el) => {
    if (el) el.disabled = true;
    try {
      await api(`/api/devices/${encodeURIComponent(key)}/approved`, { method: 'PUT', body: JSON.stringify(body) });
      deviceView(key, params);
    } catch (err) {
      if (el) el.disabled = false;
      if (el && el.type === 'checkbox') el.checked = !el.checked;
      let msg = 'Could not save. Try again.';
      try { msg = JSON.parse(String(err.message).replace(/^\d+ /, '')).error ?? msg; } catch { /* not JSON */ }
      alert(msg);
    }
  };
  view.querySelectorAll('[data-extra]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      await api(`/api/limits/${b.dataset.extra}/extra`, { method: 'POST', body: JSON.stringify({ device: key, minutes: 15 }) });
    } catch { alert('Could not add time. Try again.'); }
    deviceView(key, params);
  }));
  view.querySelector('#approvedOn')?.addEventListener('change', (e) => {
    const on = e.target.checked;
    if (on && !confirm('Only the sites on the list will work on this device. Everything else will stop loading until you allow it. Turn on?')) { e.target.checked = false; return; }
    setApproved({ on }, e.target);
  });
  view.querySelector('#approvedAdd')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const input = e.target.querySelector('input');
    if (input.value.trim()) setApproved({ add: input.value.trim() }, input);
  });
  const setStudy = async (body, el) => {
    if (el) el.disabled = true;
    try {
      await api(`/api/devices/${encodeURIComponent(key)}/study`, { method: 'PUT', body: JSON.stringify(body) });
      deviceView(key, params);
    } catch (err) {
      if (el) el.disabled = false;
      if (el && el.type === 'checkbox') el.checked = !el.checked;
      alert('Could not save. Try again.');
    }
  };
  view.querySelector('#studyOn')?.addEventListener('change', (e) => setStudy({ on: e.target.checked }, e.target));
  view.querySelector('#studyTarget')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const n = parseInt(view.querySelector('#studyMinutes').value, 10);
    if (n > 0) setStudy({ minutes: n }, view.querySelector('#studyMinutes'));
  });
  view.querySelectorAll('[data-allow]').forEach((b) => b.addEventListener('click', () => setApproved({ add: b.dataset.allow }, b)));
  view.querySelectorAll('[data-unallow]').forEach((b) => b.addEventListener('click', () => {
    if (confirm(`Stop allowing ${b.dataset.unallow} on this device?`)) setApproved({ remove: b.dataset.unallow }, b);
  }));
  view.querySelector('#suspend')?.addEventListener('click', async (e) => {
    const b = e.currentTarget; const on = b.dataset.on === '1';
    b.disabled = true; b.textContent = on ? 'Resuming…' : 'Suspending…';
    await api(`/api/devices/${encodeURIComponent(key)}/shaper`, { method: 'PUT', body: JSON.stringify({ suspended: !on }) });
    deviceView(key, params);
  });
  view.querySelector('#rename').addEventListener('click', async () => {
    if (await renameDevice(key, d.label ?? d.routerName, d.routerName ? `The router calls it "${d.routerName}".` : '')) route();
  });
  // Device identity: one-tap "same as", manual merge, and separate.
  const linkTo = async (to) => {
    const r = await api(`/api/devices/${encodeURIComponent(key)}/link`, { method: 'POST', body: JSON.stringify({ to }) });
    location.hash = `#/device/${encodeURIComponent(r.device?.key ?? to)}`;
  };
  view.querySelectorAll('[data-link2]').forEach((b) => b.addEventListener('click', () => { b.disabled = true; linkTo(b.dataset.link2); }));
  view.querySelector('#itsNew')?.addEventListener('click', async (e) => {
    e.target.disabled = true;
    await api(`/api/devices/${encodeURIComponent(key)}/known`, { method: 'POST' });
    deviceView(key, params);
  });
  view.querySelector('#linkBtn')?.addEventListener('click', () => {
    const to = view.querySelector('#linkTo').value;
    if (to) linkTo(to);
  });
  view.querySelector('#unlinkAll')?.addEventListener('click', async (e) => {
    e.target.disabled = true;
    for (const a of d.aliases) await api(`/api/devices/${encodeURIComponent(a)}/unlink`, { method: 'POST' });
    deviceView(key, params);
  });
  // Household study lock, run from the study device's page.
  const saveLock = async (patch) => { await api('/api/studylock', { method: 'PUT', body: JSON.stringify(patch) }); deviceView(key, params); };
  const checkedLock = () => [...view.querySelectorAll('[data-sl]:checked')].map((x) => x.dataset.sl);
  view.querySelector('#slOn')?.addEventListener('change', (e) => {
    if (e.target.checked) saveLock({ on: true, source: key, devices: checkedLock() });
    else saveLock({ on: false });
  });
  view.querySelectorAll('[data-sl]').forEach((cb) => cb.addEventListener('change', () => saveLock({ source: key, devices: checkedLock() })));
  // Lock mode (whitelist/blacklist) + its editable site list.
  view.querySelectorAll('input[name="slMode"]').forEach((r) => r.addEventListener('change', (e) => { if (e.target.checked) saveLock({ mode: e.target.value }); }));
  view.querySelector('#slListForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const mode = view.querySelector('input[name="slMode"]:checked')?.value === 'blacklist' ? 'blacklist' : 'whitelist';
    const lines = view.querySelector('#slList').value.split('\n').map((s) => s.trim()).filter(Boolean);
    saveLock(mode === 'blacklist' ? { block: lines } : { allow: lines });
  });
  view.querySelector('#date').addEventListener('change', (e) => { if (e.target.value) location.hash = link(new Date(e.target.value + 'T00:00')); });
  view.querySelector('#bg').addEventListener('change', (e) => { location.hash = link(day, e.target.checked); });
  view.querySelectorAll('[data-site]').forEach((tr) => tr.addEventListener('click', (e) => {
    if (e.target.closest('[data-noexpand]')) return;
    const dom = tr.querySelector('.domains');
    dom.hidden = !dom.hidden;
  }));
}

/**
 * The "Scripture study" card on a device's page: one daily study target, and the consequence(s) when
 * this device hasn't met it today — block YouTube on this device, and/or hold a chosen group of
 * devices offline (the household lock, with this device as its source). One shared target drives both.
 * `st` is data.study (this device's gate + today's study); `sl` is { lock, status } from /api/studylock.
 */
function scriptureStudyHtml(st, sl, thisKey, devs, devNm, isToday, viewerKey) {
  if (!st) return '';
  const canLock = thisKey !== 'this-pc' && !String(thisKey).startsWith('ip:');
  const lock = sl?.lock ?? { on: false, minutes: 30, source: null, devices: [] };
  const lst = sl?.status ?? { on: false, studied: 0, earned: false };
  const isSource = lock.source === thisKey;
  const otherLock = lock.on && !isSource;           // the lock is run by a different device
  const target = st.required;
  const studied = st.studied;
  const earned = studied >= target;

  // One shared, always-editable target.
  const targetForm = `<form id="studyTarget" class="row" style="margin-top:10px">
      <label>Daily study target (minutes) <input type="number" id="studyMinutes" min="1" max="600" step="1" value="${target}" style="width:5em"></label>
      <button type="submit">Save</button></form>`;

  // Consequence 1: block YouTube on this device.
  const youtube = `<label class="toggle" style="margin-top:12px"><input type="checkbox" id="studyOn" ${st.on ? 'checked' : ''}> Block YouTube on this device</label>`;

  // Consequence 2: hold a group of devices offline. Only the lock's own source device controls it here.
  let holdGroup = '';
  if (canLock && !otherLock) {
    const slOn = lock.on && isSource;
    const chips = slOn ? `<div class="chips" style="margin-top:6px">${devs.map((x) => `
        <label class="chip" style="cursor:pointer"><input type="checkbox" data-sl="${esc(x.key)}" ${lock.devices.includes(x.key) ? 'checked' : ''}> ${esc(x.name)}${x.key === viewerKey ? ' (this device)' : ''}</label>`).join('') || '<span class="small">No other devices yet.</span>'}</div>` : '';
    holdGroup = `<label class="toggle" style="margin-top:10px"><input type="checkbox" id="slOn" ${slOn ? 'checked' : ''}> Hold other devices offline</label>${chips}${slOn ? lockModeHtml(lock) : ''}`;
  } else if (canLock && otherLock) {
    const who = devNm(lock.source);
    holdGroup = `<p class="small" style="margin-top:10px">Hold other devices offline — run by <a href="#/device/${encodeURIComponent(lock.source)}">${esc(who)}</a>'s study.</p>`;
  }

  // Shared progress (this device's study today) + what each active consequence does.
  let status = '';
  const lockActive = lock.on && isSource && lst.on;
  if (isToday && (st.on || lockActive)) {
    const pct = Math.min(100, Math.round((studied / Math.max(1, target)) * 100));
    const lines = [];
    if (st.on) lines.push(earned ? 'YouTube is unlocked for the rest of today.' : 'YouTube is blocked until the bar is full.');
    if (lockActive) {
      const locked = lock.devices.map((k) => devNm(k)).join(', ');
      lines.push(earned ? `${esc(locked)} are online for the rest of today.` : `${esc(locked)} can reach only scripture sites until the bar is full.`);
    }
    status = `<div class="limit-row${earned ? ' earned' : ''}" style="margin-top:12px">
      <div class="row"><span><strong>Studied today</strong></span><span class="spacer"></span>
        <span class="small">${earned ? '<strong>done ✓</strong> · ' : ''}${studied} of ${target} min</span></div>
      <div class="limit-bar"><div style="width:${pct}%"></div></div>
      ${lines.map((l) => `<p class="small" style="margin:6px 0 0">${l}</p>`).join('')}</div>`;
  } else if (canLock && !otherLock && lock.on && isSource && !lst.on) {
    status = `<p class="small" style="color:var(--bad);margin:10px 0 0">Tick at least one device above to hold offline.</p>`;
  }

  // If this device is itself in ANOTHER device's lock group, say so.
  let heldNote = '';
  if (canLock && otherLock && lock.devices.includes(thisKey)) {
    const who = devNm(lock.source);
    heldNote = `<p class="small" style="margin-top:10px">🔒 This device is held offline until <a href="#/device/${encodeURIComponent(lock.source)}">${esc(who)}</a> does its daily scripture study (scripture sites still work).</p>`;
  }

  const anyOn = st.on || (lock.on && isSource);
  return `<div class="panel study-panel${anyOn ? ' on' : ''}${earned && anyOn ? ' done' : ''}">
    <strong>Scripture study</strong>
    <p class="small">When this device hasn't studied on the Church's scripture sites (churchofjesuschrist.org and Gospel Library) today, the options below apply. Scripture pages and videos always work. Resets at midnight.</p>
    ${targetForm}
    <p class="small" style="margin:14px 0 2px"><strong>When this device hasn't studied today:</strong></p>
    ${youtube}
    ${holdGroup}
    ${status}
    ${heldNote}
  </div>`;
}

/**
 * Mode selector + editable list for a study lock's source device. Whitelist = block everything but the
 * church sites + the allow list; blacklist = allow everything but the block list. The church's sites
 * always load either way, so study can lift the lock.
 */
function lockModeHtml(lock) {
  const mode = lock.mode === 'blacklist' ? 'blacklist' : 'whitelist';
  const list = (mode === 'whitelist' ? lock.allow : lock.block) ?? [];
  const label = mode === 'whitelist' ? 'Allowed sites — everything else is blocked' : 'Blocked sites — everything else loads';
  return `<div class="sl-mode" style="margin-top:12px">
    <p class="small" style="margin:0 0 6px"><strong>While those devices are held:</strong></p>
    <label class="toggle" style="margin-top:4px"><input type="radio" name="slMode" value="whitelist" ${mode === 'whitelist' ? 'checked' : ''}> Block everything, allow only a list</label>
    <label class="toggle" style="margin-top:4px"><input type="radio" name="slMode" value="blacklist" ${mode === 'blacklist' ? 'checked' : ''}> Allow everything, block only a list</label>
    <form id="slListForm" style="margin-top:8px">
      <label class="small" for="slList">${label} (one per line)</label>
      <textarea id="slList" rows="6" spellcheck="false" style="width:100%;box-sizing:border-box;font:inherit;font-size:13px;margin-top:4px">${esc(list.join('\n'))}</textarea>
      <div class="row" style="margin-top:6px"><button type="submit">Save</button>
        <span class="small">The Church's scripture sites always load.</span></div>
    </form>
  </div>`;
}

/** Today's daily time limits for this device, with a bar and "+15 min today". */
function limitsHtml(limits, isToday) {
  if (!limits?.length || !isToday) return '';
  return `<div class="panel limits-panel">
    <div class="row"><strong>Time limits today</strong><span class="spacer"></span><a class="small" href="#/blocking?x=1#limits">Change limits</a></div>
    ${limits.map((l) => {
      const allowed = l.minutes + l.bonus;
      const pct = Math.min(100, Math.round((l.used / Math.max(1, allowed)) * 100));
      return `<div class="limit-row${l.done ? ' done' : ''}">
        <div class="row"><span><strong>${esc(l.target)}</strong></span><span class="spacer"></span>
          <span class="small">${l.done ? '<strong>Time is up</strong> · ' : ''}${l.used} of ${allowed} min${l.bonus ? ` (includes ${l.bonus} extra)` : ''}</span>
          <button class="small-btn" data-extra="${l.id}" title="Give 15 more minutes today only">+15 min today</button></div>
        <div class="limit-bar"><div style="width:${pct}%"></div></div>
      </div>`;
    }).join('')}
    <p class="small" style="margin:8px 0 0">Estimated from lookups. Resets at midnight.</p>
  </div>`;
}

/** The "Approved sites only" panel on a device's page. */
function approvedHtml(a, tried) {
  if (!a) return '';
  const head = `
    <label class="toggle"><input type="checkbox" id="approvedOn" ${a.on ? 'checked' : ''}> <strong>Approved sites only</strong></label>`;
  if (!a.on) {
    return `<div class="panel approved-panel">${head}
      <p class="small">Turn this on and only the sites you approve will work on this device. Everything else stops loading.</p></div>`;
  }
  return `<div class="panel approved-panel on">${head}
    <p class="small">Only these sites work on this device. Each one includes its sub-sites (khanacademy.org covers www.khanacademy.org).
      The basics a phone needs to stay connected, signed in and up to date are always allowed.</p>
    <div class="chips">${a.sites.map((s) => `<span class="chip">${esc(s)} <button class="x" data-unallow="${esc(s)}" title="Remove">×</button></span>`).join('')
      || '<span class="small">No sites yet. Nothing will load.</span>'}</div>
    <form id="approvedAdd" class="row" style="margin-top:10px">
      <input type="text" placeholder="Add a site, e.g. khanacademy.org" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="300">
      <button type="submit">Allow</button>
    </form>
    ${tried?.length ? `
      <p class="small" style="margin-top:14px"><strong>Stopped in the last week.</strong>
        Apps try many of these on their own. Allow the ones a school site or app needs to work.</p>
      <table><tbody>${tried.map((t) => `
        <tr><td>${esc(t.site)}</td><td class="time">${ago(t.last)}</td><td class="num">${t.tries} ${t.tries === 1 ? 'try' : 'tries'}</td>
          <td class="num"><button class="small-btn" data-allow="${esc(t.site)}">Allow</button></td></tr>`).join('')}
      </tbody></table>` : ''}
  </div>`;
}

function categoryFor(sites, name) {
  return sites.find((s) => s.name === name)?.category ?? null;
}

function hourLabel(h) {
  if (h === 0) return '12a';
  if (h === 12) return '12p';
  return h < 12 ? `${h}a` : `${h - 12}p`;
}

async function liveView() {
  let rows = [];
  let lastId = 0;
  view.innerHTML = `
    <h1>Live</h1>
    <p class="sub">What's being opened right now, newest first. Updates every few seconds. Background lookups are left out.</p>
    <div class="panel" style="padding:4px 6px"><table>
      <thead><tr><th>Time</th><th>Device</th><th>Site or app</th><th>Address</th></tr></thead>
      <tbody id="liveRows"><tr><td colspan="4" class="empty">Waiting for activity…</td></tr></tbody>
    </table></div>`;
  const body = view.querySelector('#liveRows');
  async function tick() {
    try {
      const { rows: fresh } = await api(`/api/live?after=${lastId}`);
      if (fresh.length) {
        lastId = fresh[0].id;
        rows = [...fresh, ...rows].slice(0, 300);
        body.innerHTML = rows.map((r) => `
          <tr>
            <td class="time">${time(r.ts)}</td>
            <td>${deviceLink(r.device, r.label)}</td>
            <td>${chip(r.name, { isApp: r.isApp })}${r.blocked ? ' <span class="chip flag">blocked</span>' : ''}</td>
            <td class="domains">${esc(r.domain)}</td>
          </tr>`).join('');
      }
    } catch { /* app restarting; try again next tick */ }
  }
  await tick();
  liveTimer = setInterval(tick, 3000);
}

async function searchView(params) {
  const q = params.get('q') ?? '';
  const days = params.get('days') ?? '7';
  view.innerHTML = `
    <h1>Search</h1>
    <p class="sub">Find which devices looked up a site. Part of a name works too, e.g. <code>tiktok</code> or <code>casino</code>.</p>
    <form class="row" id="f" style="margin-bottom:16px">
      <input type="search" id="q" value="${esc(q)}" placeholder="Site name or part of one" style="min-width:280px" autofocus>
      <select id="days">
        ${[['1', 'Last 24 hours'], ['7', 'Last 7 days'], ['30', 'Last 30 days'], ['90', 'Last 90 days']].map(([v, l]) => `<option value="${v}" ${v === days ? 'selected' : ''}>${l}</option>`).join('')}
      </select>
      <button class="primary">Search</button>
    </form>
    <div id="results"></div>`;
  view.querySelector('#f').addEventListener('submit', (e) => {
    e.preventDefault();
    location.hash = `#/search?q=${encodeURIComponent(view.querySelector('#q').value)}&days=${view.querySelector('#days').value}`;
  });
  if (!q.trim()) return;
  const { rows } = await api(`/api/search?q=${encodeURIComponent(q)}&days=${days}`);
  view.querySelector('#results').innerHTML = rows.length ? `
    <div class="panel" style="padding:4px 6px"><table>
      <thead><tr><th>Device</th><th>Address</th><th>Last time</th><th class="num">Lookups</th></tr></thead>
      <tbody>${rows.map((r) => `
        <tr><td>${deviceLink(r.device, r.label)}</td><td>${esc(r.domain)}</td><td class="time">${when(r.last)}</td><td class="num">${r.lookups}</td></tr>`).join('')}
      </tbody></table></div>` : '<div class="panel empty">No matches.</div>';
}

const SUGGESTED_TERMS = ['porn', 'xxx', 'sex', 'casino', 'bet', 'vpn', 'proxy', 'omegle', 'onlyfans', 'vape'];

async function watchView() {
  const data = await api('/api/watch');
  const render = ({ terms, hits }) => {
    view.innerHTML = `
      <h1>Watch list</h1>
      <p class="sub">Words to keep an eye on. Any address containing one of these from the last 7 days shows up here.</p>
      <div class="panel">
        <form class="row" id="f">
          <input type="text" id="term" placeholder="Add a word, e.g. casino" style="min-width:240px">
          <button class="primary">Add</button>
        </form>
        <div class="chips" style="margin-top:12px">
          ${terms.length ? terms.map((t) => `<span class="chip flag">${esc(t)}<button data-del="${esc(t)}" aria-label="Remove ${esc(t)}">✕</button></span>`).join('') : '<span class="small">No words yet.</span>'}
        </div>
        ${SUGGESTED_TERMS.some((t) => !terms.includes(t)) ? `
          <p class="small" style="margin:14px 0 6px">Suggestions (click to add). <code>vpn</code> and <code>proxy</code> can catch attempts to get around monitoring.</p>
          <div class="chips">${SUGGESTED_TERMS.filter((t) => !terms.includes(t)).map((t) => `<span class="chip suggest" data-add="${t}">+ ${t}</span>`).join('')}</div>` : ''}
      </div>
      <h2>Matches in the last 7 days</h2>
      ${hits.length ? `
        <div class="panel" style="padding:4px 6px"><table>
          <thead><tr><th>Word</th><th>Device</th><th>Address</th><th>Last time</th><th class="num">Lookups</th></tr></thead>
          <tbody>${hits.map((h) => `
            <tr><td><span class="chip flag">${esc(h.term)}</span></td><td>${deviceLink(h.device, h.label)}</td><td>${esc(h.domain)}</td><td class="time">${when(h.last)}</td><td class="num">${h.lookups}</td></tr>`).join('')}
          </tbody></table></div>` : '<div class="panel empty">No matches. 👍</div>'}
      <p class="small" style="margin-top:12px">Short words can match innocent sites (for example <code>bet</code> appears in "alphabet"). Check the address before worrying.</p>`;
    view.querySelector('#f').addEventListener('submit', async (e) => {
      e.preventDefault();
      const term = view.querySelector('#term').value;
      if (term.trim()) render(await api('/api/watch', { method: 'POST', body: JSON.stringify({ term }) }));
    });
    view.querySelectorAll('[data-add]').forEach((el) => el.addEventListener('click', async () =>
      render(await api('/api/watch', { method: 'POST', body: JSON.stringify({ term: el.dataset.add }) }))));
    view.querySelectorAll('[data-del]').forEach((el) => el.addEventListener('click', async () =>
      render(await api(`/api/watch/${encodeURIComponent(el.dataset.del)}`, { method: 'DELETE' }))));
  };
  render(data);
}

const DOCS = 'https://github.com/Father-Sherman/home-net-watch/blob/main/docs';

async function setupView() {
  const s = await refreshStatus();
  const host = esc(location.hostname || 'this device');
  view.innerHTML = `
    <h1>Setup</h1>
    ${onPi ? `
    <p class="sub">Home Net Watch runs on the Pi at <strong>${host}</strong>. Once the router sends every device's lookups here, it can log and filter them.</p>
    ${s && !s.dnsListening ? `<div class="notice bad">The logger couldn't start: ${esc(s.dnsError)}</div>` : ''}
    ${s && !s.lastLookupAt ? `<div class="notice">No lookups from other devices yet. Finish step 2 below.</div>` : ''}
    <h2>Connecting your network</h2>
    <div class="panel">
      <ol class="steps">
        <li><strong>Keep the Pi's address fixed.</strong> In your router's settings, find <em>DHCP reservation</em> (sometimes called
          <em>address reservation</em> or <em>static lease</em>) and reserve <strong>${host}</strong> for the Pi.</li>
        <li><strong>Send the house's lookups to the Pi.</strong> In your router's settings, find the <em>DNS server</em> setting for the
          home network (often under <em>LAN</em> or <em>DHCP</em>). Set the primary DNS server to <strong>${host}</strong>.
          Devices pick up the change as they reconnect (turning Wi-Fi off and on speeds it up).
          <span class="small">If you also set a secondary DNS server, devices use it whenever the Pi is off, which means no filtering then.
          Leaving it empty means the internet stops while the Pi is off.</span></li>
        <li><strong>Turn off "Private DNS" or "Secure DNS"</strong> on the kids' phones and browsers, so their lookups come here.</li>
      </ol>
      <p class="small" style="margin-bottom:0">Router-by-router help and how to undo everything:
        <a href="${DOCS}/INSTALL.md" target="_blank" rel="noopener">install guide</a> ·
        <a href="${DOCS}/UNINSTALL.md" target="_blank" rel="noopener">uninstall guide</a>.</p>
    </div>
    <h2>Times Home Net Watch was off (last 30 days)</h2>
    <div class="panel">
      ${s?.downtime?.outages.length
        ? `<ul style="margin:0">${s.downtime.outages.map((o) => `<li>${outageLine(o)}</li>`).join('')}</ul>`
        : '<p style="margin:0">None recorded. (Short restarts of a minute or two, like updates, are not listed.)</p>'}
      <p class="small" style="margin-bottom:0">While Home Net Watch is off, nothing is filtered or logged.</p>
    </div>
    <h2>Turning off or moving the Pi</h2>
    <div class="panel">
      <p style="margin-top:0">Pulling the plug while the Pi is running can damage its memory card. Shut it down first: on the Pi
        (or over SSH), run <code>sudo poweroff</code>, wait about 20 seconds until the green light stops flickering, then unplug it.</p>
      <p style="margin-bottom:0"><strong>To turn it back on,</strong> plug it in. Home Net Watch starts by itself in about a minute.</p>
    </div>
    <h2>Passwords and updates</h2>
    <div class="panel">
      <ul style="margin:0">
        <li>Change the dashboard password: <code>sudo /opt/homenetwatch/scripts/set-dashboard-password.sh</code></li>
        <li>Update to the newest version: run the install command from the <a href="${DOCS}/INSTALL.md" target="_blank" rel="noopener">install guide</a> again.
          Your history, names and rules are kept.</li>
      </ul>
    </div>
    ` : `
    <p class="sub">Three one-time steps to have the whole house's lookups come through this PC.</p>
    ${s && !s.dnsListening ? `<div class="notice bad">The logger couldn't start: ${esc(s.dnsError)}</div>` : ''}
    <div class="panel">
      <ol class="steps">
        <li><strong>Keep this PC's address fixed.</strong> In your router's settings, find <em>DHCP reservation</em> and reserve this PC's current address.</li>
        <li><strong>Let other devices reach this PC.</strong> Open PowerShell <em>as administrator</em> and run:
          <pre>New-NetFirewallRule -DisplayName "Home Net Watch DNS (UDP)" -Direction Inbound -Protocol UDP -LocalPort 53 -RemoteAddress LocalSubnet -Action Allow
New-NetFirewallRule -DisplayName "Home Net Watch DNS (TCP)" -Direction Inbound -Protocol TCP -LocalPort 53 -RemoteAddress LocalSubnet -Action Allow</pre>
          <span class="small">This only accepts devices on your home network, not the internet.</span></li>
        <li><strong>Point the router at this PC.</strong> In your router's settings, set the home network's primary DNS server to this PC's address.</li>
      </ol>
      <p class="small"><strong>To undo:</strong> set the router's DNS back to automatic/default, and remove the two firewall rules
        (see the end of the <a href="${DOCS}/UNINSTALL.md" target="_blank" rel="noopener">uninstall guide</a>).</p>
    </div>
    `}
    <h2>Wi-Fi networks and device names (optional)</h2>
    <div class="panel">
      ${s?.router ? `
      <p style="margin-top:0">Home Net Watch reads the router's device list to show which Wi-Fi network each device is on and the names the router knows.</p>
      ${routerStatusHtml(s.router)}
      ${onPi ? `
      <p><strong>To save or change the router password,</strong> run on the Pi: <code>sudo /opt/homenetwatch/scripts/set-router-password.sh</code></p>
      <p class="small">It's stored in a file only Home Net Watch's own account can read. If the router ever rejects it, Home Net Watch stops
        trying until you save it again (so it can't lock the router). To remove it: <code>sudo rm /opt/homenetwatch/data/router-password</code>.</p>` : `
      <p><strong>To save or change the router password,</strong> run <code>scripts\\set-router-password.ps1</code> in PowerShell (not as administrator).</p>
      <p class="small">It's stored encrypted so only your Windows account can unlock it. To remove it, delete <code>data\\router-password.dpapi</code>.</p>`}` : `
      <p style="margin:0">Some routers can tell Home Net Watch each device's name and Wi-Fi network. Only the Actiontec C3000A is supported so far;
        see <a href="${DOCS}/CONFIG.md" target="_blank" rel="noopener">settings</a>. Without it, give each device a name on its page.</p>`}
    </div>
    <h2>Good to know</h2>
    <div class="panel small">
      <ul>
        <li>This shows which <em>sites and apps</em> a device used, not the pages, searches or messages.</li>
        <li>Phones and browsers with "Private DNS" or "Secure DNS" turned on skip this logger. Turn those off on the kids' devices.
          A device that suddenly goes quiet while it's clearly in use is a sign of this.</li>
        <li>${onPi ? "Other devices on the home Wi-Fi need the dashboard password to open this. It can't be opened from outside the house." : "Only this PC can open this dashboard. Other devices on the network can't see it."}</li>
        <li>Activity is kept for 90 days, then deleted automatically.</li>
      </ul>
    </div>`;
}

// ---------- blocking ----------

function blockLink(type, target, device) {
  const q = new URLSearchParams({ type, target, ...(device ? { device } : {}) });
  return `#/blocking?${q}#add`;
}

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const toHHMM = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const fromHHMM = (s) => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };
const minLabel = (m) => timeFmt.format(new Date(2000, 0, 1, Math.floor(m / 60), m % 60));

function daysLabel(bits) {
  if (bits === 127) return 'every day';
  if (bits === 62) return 'school nights (Mon–Fri)';
  if (bits === 65) return 'weekends';
  return DAY_NAMES.filter((_, i) => bits & (1 << i)).join(', ');
}

function describeRule(r, devName) {
  const what = r.targetType === 'all' ? 'all internet' : r.target;
  const who = r.device ? devName(r.device) : 'everyone';
  const when = r.startMin === null ? daysLabel(r.days) === 'every day' ? 'all the time' : daysLabel(r.days)
    : `${minLabel(r.startMin)} – ${minLabel(r.endMin)}, ${daysLabel(r.days)}`;
  return `Block <strong>${esc(what)}</strong> for <strong>${esc(who)}</strong>, ${esc(when)}`;
}

async function blockingView(params) {
  const [{ settings, rules, apps, lists, limits }, { devices }] = await Promise.all([api('/api/blocking'), api('/api/devices')]);
  const named = devices.filter((d) => !d.hidden || d.label).map((d) => ({ key: d.key, name: d.label ?? d.routerName ?? (d.ip ? `Unnamed (${d.ip})` : d.key) }));
  const devName = (k) => named.find((d) => d.key === k)?.name ?? devices.find((d) => d.key === k)?.label ?? 'a removed device';
  const pre = { type: params.get('type') ?? 'app', target: params.get('target') ?? '', device: params.get('device') ?? '' };

  const save = async (patch) => { await api('/api/blocking/settings', { method: 'PUT', body: JSON.stringify(patch) }); blockingView(params); };
  const ruleRow = (r) => `
        <tr>
          <td><label class="toggle"><input type="checkbox" data-enable="${r.id}" ${r.enabled ? 'checked' : ''} title="On/off"></label></td>
          <td style="${r.enabled ? '' : 'opacity:.55'}">${describeRule(r, devName)}</td>
          <td class="num"><button class="link" data-del="${r.id}">Delete</button></td>
        </tr>`;
  const siteRules = rules.filter((r) => r.targetType === 'domain'); // website names kept behind a dropdown
  const otherRules = rules.filter((r) => r.targetType !== 'domain');

  view.innerHTML = `
    <h1>Blocking</h1>
    <p class="sub">Changes take effect within about a minute. Blocking only works while ${where} is on and Home Net Watch is running.</p>

    <h2>Block categories</h2>
    <div class="panel">
      ${lists.map((l) => `
        <label class="toggle" style="color:var(--text)"><input type="checkbox" data-list="${esc(l.id)}" ${settings.lists.includes(l.id) ? 'checked' : ''}>
          <span><strong>Block ${esc(l.name.charAt(0).toLowerCase() + l.name.slice(1))}</strong></span></label>
        <p class="small" style="margin:4px 0 12px 26px">${l.domains
          ? `${l.domains.toLocaleString()} sites on the list, updated ${ago(l.updatedAt)}. Refreshed automatically every week.`
          : 'List not downloaded yet.'}${l.lastError ? ` <span style="color:var(--bad)">Last update failed: ${esc(l.lastError)}</span>` : ''}</p>`).join('')}
      <p class="small" style="margin:0">Devices on the skip list below aren't affected. If a harmless site gets blocked by mistake, tell me and I'll add an "always allow" option.</p>
    </div>

    <h2>Safe searching</h2>
    <div class="panel">
      <label class="toggle" style="color:var(--text)"><input type="checkbox" id="ss" ${settings.safeSearch ? 'checked' : ''}>
        <span><strong>Force SafeSearch</strong> on Google, Bing and DuckDuckGo. Explicit results are filtered on every device and it can't be switched off in the browser.</span></label>
      <label class="toggle" style="color:var(--text);margin-top:12px"><input type="checkbox" id="strict" ${settings.strictSearch ? 'checked' : ''}>
        <span><strong>Strict search:</strong> hide pictures in Google, Bing and DuckDuckGo results (the text results still work), and block search
        engines that can't be locked to SafeSearch (Yandex, Brave Search, Startpage, Yahoo, Ecosia and others).</span></label>
      <div class="row" style="margin-top:14px">
        <label for="yt"><strong>YouTube Restricted Mode</strong></label>
        <select id="yt">
          <option value="off" ${settings.youtube === 'off' ? 'selected' : ''}>Off</option>
          <option value="moderate" ${settings.youtube === 'moderate' ? 'selected' : ''}>Moderate (hides most mature videos)</option>
          <option value="strict" ${settings.youtube === 'strict' ? 'selected' : ''}>Strict (hides more, including some normal videos)</option>
        </select>
      </div>
      <p class="small" style="margin-bottom:6px">Skip SafeSearch, YouTube limits and category blocking for (e.g. parents' devices):</p>
      <div class="chips">${named.map((d) => `
        <label class="chip" style="cursor:pointer"><input type="checkbox" data-exempt="${esc(d.key)}" ${settings.exempt.includes(d.key) ? 'checked' : ''}> ${esc(d.name)}</label>`).join('') || '<span class="small">No devices yet.</span>'}
      </div>
    </div>

    <h2>Stop easy workarounds</h2>
    <div class="panel">
      <label class="toggle" style="color:var(--text)"><input type="checkbox" id="bypass" ${settings.preventBypass ? 'checked' : ''}>
        <span><strong>Tell Firefox and iPhones/iPads not to bypass Home Net Watch.</strong> Firefox can switch on its own private DNS, and Apple's
        iCloud Private Relay hides browsing. This uses the official signal both honor to stay off on your network.</span></label>
      <p class="small">Doesn't stop VPN apps or Android "Private DNS" set by hand. The watch list words <code>vpn</code> and <code>proxy</code> help spot those.</p>
    </div>

    <h2>Block rules</h2>
    <div class="panel" style="padding:4px 6px">
      ${rules.length ? `
        ${otherRules.length ? `<table><tbody>${otherRules.map(ruleRow).join('')}</tbody></table>` : ''}
        ${siteRules.length ? `<details class="rule-sites"${otherRules.length ? ' style="margin-top:6px"' : ''}>
          <summary>Blocked websites (${siteRules.length})</summary>
          <table style="margin-top:4px"><tbody>${siteRules.map(ruleRow).join('')}</tbody></table>
        </details>` : ''}`
        : '<div class="empty">No rules yet. Add one below.</div>'}
    </div>

    <h2 id="add">Add a rule</h2>
    <form class="panel" id="ruleForm">
      <div class="row">
        <strong style="width:70px">Block</strong>
        <select id="rType">
          <option value="app" ${pre.type === 'app' ? 'selected' : ''}>an app</option>
          <option value="domain" ${pre.type === 'domain' ? 'selected' : ''}>a website</option>
          <option value="all" ${pre.type === 'all' ? 'selected' : ''}>all internet (bedtime)</option>
        </select>
        <select id="rApp">${apps.map((a) => `<option ${a.name === pre.target ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select>
        <input type="text" id="rDomain" placeholder="e.g. roblox.com" value="${pre.type === 'domain' ? esc(pre.target) : ''}">
      </div>
      <div class="row" style="margin-top:12px">
        <strong style="width:70px">For</strong>
        <select id="rDevice">
          <option value="">Everyone</option>
          ${named.map((d) => `<option value="${esc(d.key)}" ${d.key === pre.device ? 'selected' : ''}>${esc(d.name)}</option>`).join('')}
        </select>
      </div>
      <div class="row" style="margin-top:12px">
        <strong style="width:70px">When</strong>
        <select id="rWhen"><option value="always">All the time</option><option value="hours">Only between…</option></select>
        <span id="rHours" class="row" hidden>
          <input type="time" id="rStart" value="21:00"> and <input type="time" id="rEnd" value="07:00">
        </span>
      </div>
      <div class="row" style="margin-top:12px">
        <strong style="width:70px">Days</strong>
        <span class="chips">${DAY_NAMES.map((n, i) => `<label class="chip" style="cursor:pointer"><input type="checkbox" data-day="${i}" checked> ${n}</label>`).join('')}</span>
      </div>
      <p class="small" id="rNote"></p>
      <div class="row"><button class="primary">Add rule</button><span class="small" id="rErr" style="color:var(--bad)"></span></div>
    </form>

    <h2 id="limits">Daily time limits</h2>
    <p class="small">Time is estimated from when the device looks the app or site up, the same way the timeline on a device's page
      is built. Once the time is used up it's blocked until midnight. Something already playing may keep going for a few minutes.</p>
    <div class="panel" style="padding:4px 6px">
      ${limits.length ? `<table><tbody>${limits.map((l) => `
        <tr>
          <td><label class="toggle"><input type="checkbox" data-lenable="${l.id}" ${l.enabled ? 'checked' : ''} title="On/off"></label></td>
          <td style="${l.enabled ? '' : 'opacity:.55'}"><strong>${esc(l.target)}</strong>, ${l.minutes} min a day for
            <strong>${esc(l.device ? devName(l.device) : 'each device')}</strong>, ${esc(daysLabel(l.days))}</td>
          <td class="num"><button class="link" data-ldel="${l.id}">Delete</button></td>
        </tr>`).join('')}</tbody></table>` : '<div class="empty">No time limits yet.</div>'}
    </div>
    <form class="panel" id="limitForm" style="margin-top:12px">
      <div class="row">
        <strong style="width:70px">Limit</strong>
        <select id="lType"><option value="app">an app</option><option value="domain">a website</option></select>
        <select id="lApp">${apps.map((a) => `<option>${esc(a.name)}</option>`).join('')}</select>
        <input type="text" id="lDomain" placeholder="e.g. roblox.com" hidden>
      </div>
      <div class="row" style="margin-top:12px">
        <strong style="width:70px">To</strong>
        <select id="lMinutes">${[15, 30, 45, 60, 90, 120, 180, 240].map((m) => `<option value="${m}" ${m === 60 ? 'selected' : ''}>${m < 60 ? `${m} minutes` : `${m / 60} hour${m === 60 ? '' : 's'}`}</option>`).join('')}</select>
        <span>a day</span>
      </div>
      <div class="row" style="margin-top:12px">
        <strong style="width:70px">For</strong>
        <select id="lDevice">
          <option value="">Each device (each gets its own time; skip-list devices aren't limited)</option>
          ${named.map((d) => `<option value="${esc(d.key)}">${esc(d.name)}</option>`).join('')}
        </select>
      </div>
      <div class="row" style="margin-top:12px">
        <strong style="width:70px">Days</strong>
        <span class="chips">${DAY_NAMES.map((n, i) => `<label class="chip" style="cursor:pointer"><input type="checkbox" data-lday="${i}" checked> ${n}</label>`).join('')}</span>
      </div>
      <div class="row" style="margin-top:12px"><button class="primary">Add time limit</button><span class="small" id="lErr" style="color:var(--bad)"></span></div>
    </form>

    <p class="small">Tip: the router's own <em>Access Scheduler</em> (Advanced Setup → Access Scheduler) also cuts internet by device and works even when ${where} is off.</p>
  `;

  view.querySelectorAll('[data-list]').forEach((cb) => cb.addEventListener('change', () => {
    save({ lists: [...view.querySelectorAll('[data-list]:checked')].map((x) => x.dataset.list) });
  }));
  view.querySelector('#ss').addEventListener('change', (e) => save({ safeSearch: e.target.checked }));
  view.querySelector('#strict').addEventListener('change', (e) => save({ strictSearch: e.target.checked }));
  view.querySelector('#yt').addEventListener('change', (e) => save({ youtube: e.target.value }));
  view.querySelector('#bypass').addEventListener('change', (e) => save({ preventBypass: e.target.checked }));
  view.querySelectorAll('[data-exempt]').forEach((cb) => cb.addEventListener('change', () => {
    save({ exempt: [...view.querySelectorAll('[data-exempt]:checked')].map((x) => x.dataset.exempt) });
  }));
  view.querySelectorAll('[data-enable]').forEach((cb) => cb.addEventListener('change', async () => {
    await api(`/api/blocking/rules/${cb.dataset.enable}`, { method: 'PATCH', body: JSON.stringify({ enabled: cb.checked }) });
    blockingView(params);
  }));
  view.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
    await api(`/api/blocking/rules/${b.dataset.del}`, { method: 'DELETE' });
    blockingView(params);
  }));

  const type = view.querySelector('#rType');
  const when = view.querySelector('#rWhen');
  const sync = () => {
    view.querySelector('#rApp').hidden = type.value !== 'app';
    view.querySelector('#rDomain').hidden = type.value !== 'domain';
    view.querySelector('#rHours').hidden = when.value !== 'hours';
    view.querySelector('#rNote').textContent = type.value === 'all'
      ? 'Blocks every site and app for the chosen device(s). Pick "Only between…" for a bedtime cutoff.'
      : type.value === 'domain' ? 'Also blocks everything under it (e.g. roblox.com covers www.roblox.com).' : '';
  };
  type.addEventListener('change', () => { if (type.value === 'all') when.value = 'hours'; sync(); });
  when.addEventListener('change', sync);
  if (pre.type === 'all') when.value = 'hours';
  sync();

  view.querySelector('#ruleForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const days = [...view.querySelectorAll('[data-day]:checked')].reduce((b, x) => b | (1 << Number(x.dataset.day)), 0);
    const body = {
      targetType: type.value,
      target: type.value === 'app' ? view.querySelector('#rApp').value : view.querySelector('#rDomain').value,
      device: view.querySelector('#rDevice').value || null,
      days,
      startMin: when.value === 'hours' ? fromHHMM(view.querySelector('#rStart').value) : null,
      endMin: when.value === 'hours' ? fromHHMM(view.querySelector('#rEnd').value) : null,
    };
    if (!days) { view.querySelector('#rErr').textContent = 'Pick at least one day.'; return; }
    try {
      await api('/api/blocking/rules', { method: 'POST', body: JSON.stringify(body) });
      history.replaceState(null, '', '#/blocking');
      await blockingView(new URLSearchParams());
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err) {
      view.querySelector('#rErr').textContent = err.message.includes('400') ? 'Check the website name and times.' : err.message;
    }
  });
  if (location.hash.endsWith('#add')) view.querySelector('#add').scrollIntoView();

  const lType = view.querySelector('#lType');
  lType.addEventListener('change', () => {
    view.querySelector('#lApp').hidden = lType.value !== 'app';
    view.querySelector('#lDomain').hidden = lType.value !== 'domain';
  });
  view.querySelectorAll('[data-lenable]').forEach((cb) => cb.addEventListener('change', async () => {
    try {
      await api(`/api/limits/${cb.dataset.lenable}`, { method: 'PATCH', body: JSON.stringify({ enabled: cb.checked }) });
    } catch { alert('Could not save. Try again.'); }
    blockingView(params);
  }));
  view.querySelectorAll('[data-ldel]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm('Delete this time limit?')) return;
    try {
      await api(`/api/limits/${b.dataset.ldel}`, { method: 'DELETE' });
    } catch { alert('Could not delete. Try again.'); }
    blockingView(params);
  }));
  view.querySelector('#limitForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = view.querySelector('#lErr');
    const days = [...view.querySelectorAll('[data-lday]:checked')].reduce((b, x) => b | (1 << Number(x.dataset.lday)), 0);
    if (!days) { err.textContent = 'Pick at least one day.'; return; }
    const body = {
      targetType: lType.value,
      target: lType.value === 'app' ? view.querySelector('#lApp').value : view.querySelector('#lDomain').value,
      minutes: Number(view.querySelector('#lMinutes').value),
      device: view.querySelector('#lDevice').value || null,
      days,
    };
    try {
      await api('/api/limits', { method: 'POST', body: JSON.stringify(body) });
      await blockingView(params);
      view.querySelector('#limits').scrollIntoView();
    } catch (ex) {
      err.textContent = ex.message.includes('400') ? 'Check the website name.' : ex.message;
    }
  });
  if (location.hash.endsWith('#limits')) view.querySelector('#limits').scrollIntoView();
}

function routerStatusHtml(r) {
  if (!r) return '';
  if (!r.configured) return '<p class="small"><strong>Status:</strong> no password saved yet.</p>';
  if (r.lastError) return `<div class="notice">${esc(r.lastError)}</div>`;
  if (r.lastSync) return `<p class="small"><strong>Status:</strong> working. Last read ${ago(r.lastSync)}, ${r.devices} devices connected. Updates every 5 minutes.</p>`;
  return '<p class="small"><strong>Status:</strong> password saved; first check pending.</p>';
}

// ---------- bandwidth ----------

function fmtRate(bps) {
  if (!bps || bps < 1) return '0';
  if (bps >= 1e6) return `${(bps / 1e6).toFixed(1)} Mbps`;
  if (bps >= 1e3) return `${Math.round(bps / 1e3)} Kbps`;
  return `${Math.round(bps)} bps`;
}

// kbit/s <-> Mbps for the input boxes
const kbitToMbps = (k) => (k == null ? '' : +(k / 1000).toFixed(k % 1000 ? 2 : 0));
const mbpsToKbit = (m) => { const n = parseFloat(m); return Number.isFinite(n) && n > 0 ? Math.round(n * 1000) : null; };

function usageBar(bps, scaleKbit) {
  const scaleBps = (scaleKbit || 50000) * 1000;
  const pct = Math.max(0, Math.min(100, (bps / scaleBps) * 100));
  return `<div class="ubar"><span style="width:${pct.toFixed(1)}%"></span></div>`;
}

// Why an enrolled device is or isn't actually being steered: dot colour + tooltip.
const BW_STATE = {
  steered: ['#2e9e5b', 'Active — priority and caps apply'],
  offline: ['#e0a400', 'Not on the network right now'],
  'no-link': ['#e0a400', "Can't be steered — the Pi doesn't see this device directly"],
  disabled: ['var(--muted)', 'Bandwidth control is off'],
  exempt: ['var(--muted)', 'Admin PC — never shaped'],
};

async function bandwidthView() {
  const s = await api('/api/shaper');
  if (!s.available) {
    view.innerHTML = `<h1>Bandwidth</h1>
      <div class="notice">Per-device bandwidth control runs on the Pi. It isn't available on this computer.</div>`;
    return;
  }
  const { devices } = await api('/api/devices');
  const nameOf = (key) => {
    const d = devices.find((x) => x.key === key);
    return d ? (d.label ?? d.routerName ?? (d.ip ? `Unnamed (${d.ip})` : key)) : key;
  };
  const settings = s.settings;
  const THRESH = 20000; // bits/s — below this a device reads as idle
  let statusByKey = new Map((s.status || []).map((x) => [x.key, x]));
  const manageable = (key) => { const d = devices.find((x) => x.key === key); return !!(d && d.mac) && key !== 'this-pc' && !String(key).startsWith('ip:'); };
  let liveByKey = new Map(); // key -> { down, up, conns, ip }
  let liveOk = false;
  let lastMembers = '';   // which devices are shown (order-independent)
  let lastOrderAt = 0;    // when the rows were last re-sorted
  const lastRate = new Map();   // key -> { down, up, at } : most recent real usage, held briefly
  const HOLD_MS = 12000;        // keep showing a device's last usage this long after its final burst
  const memberSig = () => devices.filter((d) => !d.hidden).map((d) => d.key).sort().join(',');
  const editing = () => view.contains(document.activeElement) && /INPUT|SELECT/.test(document.activeElement.tagName || '');

  // Rolling per-device history for the "last minute" chart: one sample per poll.
  const bwHist = new Map();     // key -> [{ at, down, up }]
  const BW_WINDOW_MS = 60000;
  let bwDir = 'down';           // which direction the chart shows
  function recordBw(now) {
    for (const d of devices) {
      if (d.hidden) continue;
      const r = liveByKey.get(d.key) || { down: 0, up: 0 };
      let arr = bwHist.get(d.key);
      if (!arr) { arr = []; bwHist.set(d.key, arr); }
      arr.push({ at: now, down: r.down || 0, up: r.up || 0 });
      while (arr.length && now - arr[0].at > BW_WINDOW_MS) arr.shift();
    }
  }
  const avgBw = (key) => {
    const arr = bwHist.get(key) || [];
    if (!arr.length) return 0;
    return arr.reduce((a, s) => a + (bwDir === 'down' ? s.down : s.up), 0) / arr.length;
  };

  // Order by who used bandwidth most recently (then biggest, then name). Devices that
  // haven't used any this session sink to the bottom alphabetically.
  const shownKeys = () => devices.filter((d) => !d.hidden).map((d) => d.key).sort((a, b) => {
    const la = lastRate.get(a), lb = lastRate.get(b);
    const ta = la ? la.at : 0, tb = lb ? lb.at : 0;
    if (tb !== ta) return tb - ta;
    const ma = la ? la.down + la.up : 0, mb = lb ? lb.down + lb.up : 0;
    if (mb !== ma) return mb - ma;
    return nameOf(a).localeCompare(nameOf(b));
  });

  const rateHtml = (key) => {
    const r = liveByKey.get(key) || { down: 0, up: 0 };
    if (r.down + r.up > THRESH) return `↓ ${fmtRate(r.down)}&nbsp;&nbsp;↑ ${fmtRate(r.up)}`;
    const held = lastRate.get(key); // linger on the last real usage so it doesn't flash to idle
    if (held && Date.now() - held.at < HOLD_MS) return `↓ ${fmtRate(held.down)}&nbsp;&nbsp;↑ ${fmtRate(held.up)}`;
    return '<span style="color:var(--muted)">idle</span>';
  };
  function dotFor(key) {
    const st = statusByKey.get(key);
    if (!st) return { color: 'var(--muted)', title: manageable(key) ? 'Not managed' : 'Not shaped' };
    const [color, base] = BW_STATE[st.state] || BW_STATE.disabled;
    let title = base;
    if (st.randomized && (st.state === 'offline' || st.state === 'no-link')) title += ' — rotating Wi-Fi address; re-add if needed';
    return { color, title };
  }

  function cardHtml(key) {
    const r = liveByKey.get(key) || { down: 0, up: 0, ip: '' };
    const dev = devices.find((x) => x.key === key);
    const ip = r.ip || dev?.ip || '';
    const dot = dotFor(key);
    let controls;
    if (manageable(key)) {
      // Every steerable device is auto-managed at P3; the controls just set overrides.
      const c = settings.devices[key] || { priority: 3, downKbit: null, upKbit: null };
      const prioOpts = [1, 2, 3, 4, 5].map((n) => `<option value="${n}" ${(c.priority || 3) === n ? 'selected' : ''}>P${n}</option>`).join('');
      controls = `<select class="bw-prio" title="Priority. P1 is guaranteed 90% of the line when it's busy (and can use all of it when nothing else needs it); P2–P5 share what's left, higher first.">${prioOpts}</select>
        <input type="number" min="0.064" step="0.5" class="bw-down-cap" value="${kbitToMbps(c.downKbit)}" placeholder="↓ cap" title="Download cap (Mbps)" style="width:5.6em">
        <input type="number" min="0.064" step="0.5" class="bw-up-cap" value="${kbitToMbps(c.upKbit)}" placeholder="↑ cap" title="Upload cap (Mbps)" style="width:5.6em">`;
    } else {
      controls = '<span class="small" style="color:var(--muted)">—</span>';
    }
    return `<div class="bw-dev" data-key="${esc(key)}" style="display:flex;align-items:center;gap:8px;padding:6px 2px;border-bottom:1px solid var(--border,#2a2a2a)">
      <span class="bw-dot" title="${esc(dot.title)}" style="color:${dot.color};font-size:10px">●</span>
      <span style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:8.5em">${esc(nameOf(key))}</span>
      <span class="small" style="color:var(--muted);white-space:nowrap">${esc(ip)}</span>
      <span class="bw-rate small" style="margin-left:auto;white-space:nowrap;text-align:right">${rateHtml(key)}</span>
      <span class="row" style="gap:4px;flex-wrap:wrap;justify-content:flex-end">${controls}</span>
    </div>`;
  }

  function bindCard(el) {
    const key = el.dataset.key;
    const save = async (patch) => {
      const c = settings.devices[key] || { priority: 3, downKbit: null, upKbit: null };
      const r = await api(`/api/devices/${encodeURIComponent(key)}/shaper`,
        { method: 'PUT', body: JSON.stringify({ downKbit: c.downKbit, upKbit: c.upKbit, priority: c.priority, ...patch }) });
      Object.assign(settings, r.settings);
    };
    el.querySelector('.bw-down-cap')?.addEventListener('change', (e) => save({ downKbit: mbpsToKbit(e.target.value) }));
    el.querySelector('.bw-up-cap')?.addEventListener('change', (e) => save({ upKbit: mbpsToKbit(e.target.value) }));
    el.querySelector('.bw-prio')?.addEventListener('change', (e) => save({ priority: Number(e.target.value) }));
  }

  function renderCards() {
    const keys = shownKeys();
    lastMembers = memberSig();
    lastOrderAt = Date.now();
    const cards = view.querySelector('#bw-cards');
    if (!cards) return;
    cards.innerHTML = keys.length
      ? keys.map(cardHtml).join('')
      : (liveOk ? '<p class="small">No devices found.</p>' : '<p class="small">Reading usage from the router…</p>');
    cards.querySelectorAll('.bw-dev').forEach(bindCard);
  }

  function updateNumbers() {
    view.querySelectorAll('#bw-cards .bw-dev').forEach((el) => {
      const key = el.dataset.key;
      el.querySelector('.bw-rate').innerHTML = rateHtml(key);
      const dot = el.querySelector('.bw-dot'); const d = dotFor(key);
      if (dot) { dot.style.color = d.color; dot.title = d.title; }
    });
  }

  // "Last minute" chart: each active device's average throughput over the window, drawn
  // against the line capacity, with a tick marking the device's cap (getting vs cap).
  function renderBwChart() {
    const host = view.querySelector('#bw-chart');
    if (!host) return;
    const scaleKbit = (bwDir === 'down' ? settings.downlinkKbit : settings.uplinkKbit) || 0;
    const rows = devices.filter((d) => !d.hidden).map((d) => ({ key: d.key, avg: avgBw(d.key) }))
      .filter((x) => x.avg > THRESH).sort((a, b) => b.avg - a.avg);
    const scaleBps = (scaleKbit ? scaleKbit * 1000 : Math.max(1, ...rows.map((r) => r.avg)) * 1.15) || 1;
    const toggle = `<span class="bwc-toggle small">
        <button class="${bwDir === 'down' ? 'on' : ''}" data-dir="down">↓ Download</button><button class="${bwDir === 'up' ? 'on' : ''}" data-dir="up">↑ Upload</button>
      </span>`;
    let body;
    if (!rows.length) {
      body = `<p class="small" style="color:var(--muted);margin:8px 2px 0">No ${bwDir === 'down' ? 'download' : 'upload'} traffic in the last minute.</p>`;
    } else {
      body = rows.map(({ key, avg }) => {
        const capKbit = bwDir === 'down' ? settings.devices[key]?.downKbit : settings.devices[key]?.upKbit;
        const fillPct = Math.max(0, Math.min(100, (avg / scaleBps) * 100));
        const capPct = capKbit ? Math.min(100, ((capKbit * 1000) / scaleBps) * 100) : null;
        const pinned = capKbit && avg >= capKbit * 1000 * 0.9; // sitting at (or near) its cap
        const marker = capPct != null ? `<span class="bwc-cap" style="left:${capPct.toFixed(1)}%" title="Cap ${kbitToMbps(capKbit)} Mbps"></span>` : '';
        return `<div class="bwc-row">
          <span class="bwc-name" title="${esc(nameOf(key))}">${esc(nameOf(key))}</span>
          <span class="bwc-bar${pinned ? ' pinned' : ''}"><span class="bwc-fill" style="width:${fillPct.toFixed(1)}%"></span>${marker}</span>
          <span class="bwc-val small">${fmtRate(avg)} <span style="color:var(--muted)">/ ${capKbit ? kbitToMbps(capKbit) + ' cap' : 'no cap'}</span></span>
        </div>`;
      }).join('');
    }
    host.innerHTML = `<div class="row" style="align-items:center;gap:8px">
        <strong>Last minute · getting vs cap</strong><span style="flex:1"></span>${toggle}
      </div>
      <div class="small" style="color:var(--muted);margin:2px 0 6px">${scaleKbit ? `full width = your ${Math.round(scaleKbit / 1000)} Mbps line` : 'scaled to the busiest device'} · the tick marks each device’s cap</div>
      ${body}`;
    host.querySelectorAll('.bwc-toggle button').forEach((b) => b.addEventListener('click', () => { bwDir = b.dataset.dir; renderBwChart(); }));
  }

  view.innerHTML = `
    <h1>Bandwidth</h1>
    <p class="sub">Every device and what it's using. Give any device a priority or a cap.</p>
    <div class="panel" style="margin:8px 0;padding:8px 10px">
      <label class="row" style="gap:6px"><input type="checkbox" id="bw-enabled" ${settings.enabled ? 'checked' : ''}><span>Bandwidth control</span></label>
      <div class="small row" style="gap:10px;margin-top:6px;flex-wrap:wrap">
        <span style="color:var(--muted)">Plan speed, Mbps (needed for priority):</span>
        <label>↓ <input type="number" id="bw-downlink" min="1" step="1" value="${settings.downlinkKbit ? Math.round(settings.downlinkKbit / 1000) : ''}" placeholder="200" style="width:4.5em"></label>
        <label>↑ <input type="number" id="bw-uplink" min="1" step="1" value="${settings.uplinkKbit ? Math.round(settings.uplinkKbit / 1000) : ''}" placeholder="20" style="width:4.5em"></label>
      </div>
      <div class="hint small" style="margin-top:6px;color:var(--muted)">When on, every device is managed at P3 — set a priority or cap only where you want to change it. A P1 device is guaranteed 90% of the line whenever it's busy (and can use all of it when nothing else needs it).</div>
    </div>
    <div id="bw-chart" class="panel" style="margin:8px 0;padding:10px"></div>
    <div id="bw-cards"></div>`;

  view.querySelector('#bw-enabled').onchange = async (e) => {
    await api('/api/shaper', { method: 'PUT', body: JSON.stringify({ enabled: e.target.checked }) });
    settings.enabled = e.target.checked;
  };
  view.querySelector('#bw-downlink').onchange = async (e) => {
    const r = await api('/api/shaper', { method: 'PUT', body: JSON.stringify({ downlinkKbit: mbpsToKbit(e.target.value) ?? 0 }) });
    settings.downlinkKbit = r.settings.downlinkKbit;
  };
  view.querySelector('#bw-uplink').onchange = async (e) => {
    const r = await api('/api/shaper', { method: 'PUT', body: JSON.stringify({ uplinkKbit: mbpsToKbit(e.target.value) ?? 0 }) });
    settings.uplinkKbit = r.settings.uplinkKbit;
  };

  renderCards();
  lastOrderAt = 0; // let the first live sample sort by recency immediately, then hold for a minute

  // Live usage from the router's NAT table; refresh enrollment status every ~10s so dots stay honest.
  clearInterval(liveTimer);
  let tick = 0;
  const poll = async () => {
    if (!location.hash.startsWith('#/bandwidth')) return clearInterval(liveTimer);
    try {
      const data = await api('/api/bandwidth/live');
      liveOk = !!data.available;
      if (liveOk) {
        liveByKey = new Map((data.devices || []).map((d) => [d.key, { down: d.downBitsPerSec, up: d.upBitsPerSec, conns: d.conns, ip: d.ip }]));
        const now = Date.now();
        for (const [key, r] of liveByKey) if (r.down + r.up > THRESH) lastRate.set(key, { down: r.down, up: r.up, at: now });
        recordBw(now);
      }
    } catch { /* keep last numbers */ }
    if (tick++ % 4 === 0) {
      try {
        const sh = await api('/api/shaper');
        if (sh.available) {
          statusByKey = new Map((sh.status || []).map((x) => [x.key, x]));
          const before = Object.keys(settings.devices).sort().join(',');
          Object.assign(settings, sh.settings);
          if (Object.keys(sh.settings.devices).sort().join(',') !== before && !editing()) { renderCards(); renderBwChart(); return; }
        }
      } catch { /* ignore */ }
    }
    // Re-sort the rows only when the set of devices changes, or once a minute —
    // otherwise just update the numbers in place so positions don't jump around.
    const reorder = memberSig() !== lastMembers || Date.now() - lastOrderAt > 60000;
    if (reorder && !editing()) renderCards();
    else updateNumbers();
    renderBwChart();
  };
  await poll();
  liveTimer = setInterval(poll, 2500);
}

// ---------- page routing ----------

async function route() {
  clearInterval(liveTimer);
  const [path, rawQuery] = (location.hash.slice(1) || '/').split('?');
  const query = rawQuery?.split('#')[0];
  const params = new URLSearchParams(query ?? '');
  const section = path.startsWith('/device') ? 'devices' : path.split('/')[1] || 'devices';
  document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === section));
  try {
    if (path.startsWith('/device/')) await deviceView(decodeURIComponent(path.slice('/device/'.length)), params);
    else if (path === '/live') await liveView();
    else if (path === '/search') await searchView(params);
    else if (path === '/watch') await watchView();
    else if (path === '/blocking') await blockingView(params);
    else if (path === '/bandwidth') await bandwidthView();
    else if (path === '/setup') await setupView();
    else await devicesView();
  } catch (e) {
    view.innerHTML = `<div class="notice bad">Something went wrong: ${esc(e.message)}. Is the app still running?</div>`;
  }
}

window.addEventListener('hashchange', route);
// Learn whether this is the Pi or the PC first, so the wording is right.
refreshStatus().finally(route);
setInterval(refreshStatus, 15_000);
