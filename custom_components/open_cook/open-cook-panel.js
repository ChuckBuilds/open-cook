/*
 * Open Cook — sidebar panel (v3).
 * Independent per-item cooks on a shared grill: each probe has its own On/Wrap/
 * Sauce/Flip/Done timeline, start clock, and target. Grill temp + target + notes
 * are shared. Self-drawn SVG heat chart (no external libs): legend with live
 * values, value labels at the line ends, round axis ticks, a scale that ignores
 * brief sensor dropouts, shaded grill target band, and hover/touch read-out.
 */
const WINDOW_HOURS = 12;
// Readings outside this range are probe glitches (disconnects report e.g. 129000 / -12000).
const PLAUSIBLE_MIN = -50, PLAUSIBLE_MAX = 1500;
const plausible = (v) => v >= PLAUSIBLE_MIN && v <= PLAUSIBLE_MAX;
const pad2 = (n) => String(n).padStart(2, "0");
const toLocalInput = (ts) => {
  const d = new Date(ts * 1000);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};
const fmtTime = (ts) => new Date(ts * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const esc = (s) => String(s == null ? "" : s).replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]));
// Readings to at most one decimal ("186.8", "290"); raw sensor floats can be long.
const fmtNum = (v) => (v == null || isNaN(v) ? "—" : String(Math.round(Number(v) * 10) / 10));
// Round axis step (1, 2, 2.5 or 5 × 10^n) giving about `n` intervals over `span`.
const niceStep = (span, n) => {
  const raw = Math.max(span, 1e-6) / Math.max(1, n), mag = Math.pow(10, Math.floor(Math.log10(raw)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * mag >= raw) return m * mag;
  return 10 * mag;
};
// Clock-aligned time ticks (every 5 / 10 / 15 / 30 min, 1 h, ...) between t0 and t1 (ms).
const timeTicks = (t0, t1, maxLabels) => {
  const span = Math.max(1, t1 - t0) / 60000;
  const step = [1, 2, 5, 10, 15, 20, 30, 60, 120, 180, 240, 360, 720].find((m) => span / m <= maxLabels) || 720;
  const d = new Date(t0); d.setSeconds(0, 0);
  if (step < 60) d.setMinutes(Math.ceil(d.getMinutes() / step) * step);
  else { d.setMinutes(0); while (d.getTime() < t0 || d.getHours() % (step / 60)) d.setHours(d.getHours() + 1); }
  const out = []; for (let t = d.getTime(); t <= t1; t += step * 60000) out.push(t);
  return out;
};
// Points that are brief dropouts/spikes (lid open, probe pulled, a garbage frame):
// far from the median of the surrounding ±3 min. Used only to choose the y-scale;
// every point is still drawn (clipped at the plot edge).
const SPIKE_WINDOW_MS = 3 * 60 * 1000;
const steadyValues = (pts) => {
  const out = []; let lo = 0, hi = 0;
  for (let i = 0; i < pts.length; i++) {
    const t = pts[i].t;
    while (pts[lo].t < t - SPIKE_WINDOW_MS) lo++;
    while (hi + 1 < pts.length && pts[hi + 1].t <= t + SPIKE_WINDOW_MS) hi++;
    const w = pts.slice(lo, hi + 1).map((p) => p.v).sort((a, b) => a - b);
    const med = w[w.length >> 1];
    const mad = w.map((v) => Math.abs(v - med)).sort((a, b) => a - b)[w.length >> 1];
    if (Math.abs(pts[i].v - med) <= Math.max(3 * 1.4826 * mad, 15, 0.15 * Math.abs(med))) out.push(pts[i].v);
  }
  return out;
};

class OpenCookPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._hass = null; this._cook = null; this._history = {};
    this._unsub = null; this._timers = []; this._editingEvent = null; this._built = false;
  }
  set hass(hass) { const f = !this._hass; this._hass = hass; if (f) this._init(); else this._paintLive(); }
  set narrow(n) { this._narrow = n; }
  connectedCallback() { if (!this._built) this._build(); }
  // Same event ha-menu-button fires: opens the sidebar drawer on phones / the companion app.
  _toggleMenu() { this.dispatchEvent(new Event("hass-toggle-menu", { bubbles: true, composed: true })); }
  disconnectedCallback() {
    if (this._unsub) this._unsub.then((u) => u && u());
    this._timers.forEach(clearInterval); this._timers = []; clearTimeout(this._tipTimer);
    if (this._onResize) window.removeEventListener("resize", this._onResize);
  }

  async _init() {
    this._build();
    try {
      this._unsub = this._hass.connection.subscribeMessage(
        (msg) => {
          // History is fetched per charted sensor; the first message (or a new grill
          // sensor / added reading) changes that set, so fetch now rather than leave
          // the chart empty until the next 20 s refresh.
          const before = this._entities().join("|");
          this._cook = msg; this._render();
          if (this._entities().join("|") !== before) this._loadHistory().then(() => this._renderChart());
        },
        { type: "open_cook/subscribe" });
    } catch (e) {
      this.shadowRoot.getElementById("err").textContent = "Could not reach the Open Cook integration.";
    }
    await this._loadHistory(); this._render();
    this._timers.push(setInterval(() => this._loadHistory().then(() => this._renderChart()), 20000));
    this._timers.push(setInterval(() => this._paintLive(), 1000));
    this._onResize = () => this._renderChart();
    window.addEventListener("resize", this._onResize);
  }

  _entities() {
    const c = this._cook || {}; const ids = new Set();
    if (c.grill_entity) ids.add(c.grill_entity);
    (c.probes || []).forEach((p) => (p.readings || []).forEach((r) => ids.add(r)));
    return [...ids];
  }
  async _loadHistory() {
    const ids = this._entities(); if (!this._hass || !ids.length) return;
    const end = new Date(); const start = new Date(end.getTime() - WINDOW_HOURS * 3600 * 1000);
    try {
      const res = await this._hass.callWS({
        type: "history/history_during_period", start_time: start.toISOString(),
        end_time: end.toISOString(), entity_ids: ids, minimal_response: true, no_attributes: true });
      const out = {};
      for (const id of ids) out[id] = (res[id] || [])
        .map((r) => ({ t: r.lu != null ? r.lu * 1000 : Date.parse(r.last_updated), v: parseFloat(r.s != null ? r.s : r.state) }))
        .filter((p) => !isNaN(p.v) && !isNaN(p.t) && plausible(p.v));
      this._history = out;
    } catch (e) {}
  }

  _st(eid) { return this._hass && eid ? this._hass.states[eid] : null; }
  _unit(eid) { const s = this._st(eid); return (s && s.attributes.unit_of_measurement) || "°"; }
  _val(eid) {
    const s = this._st(eid); if (!s || ["unknown", "unavailable", ""].includes(s.state)) return null;
    const n = parseFloat(s.state); return isNaN(n) ? null : n;
  }
  _isF(eid) { return this._unit(eid).toUpperCase().includes("F"); }
  _tempEntities() {
    if (!this._hass) return [];
    return Object.keys(this._hass.states)
      .filter((id) => id.startsWith("sensor.") && this._hass.states[id].attributes.device_class === "temperature").sort();
  }

  _svc(n, d) { this._hass.callService("open_cook", n, d || {}); }
  _itemEvent(pid, ev) { this._svc("item_event", { probe_id: pid, event: ev }); }
  _resetItem(pid) { this._svc("reset_item", { probe_id: pid }); }
  _note(label) { this._svc("note", { label }); }
  _reset() { this._svc("reset"); }
  _addProbe() { this._svc("add_probe", { name: `Probe ${(this._cook.probes || []).length + 1}`, readings: [] }); }
  _updateProbe(id, f) { this._svc("update_probe", { id, ...f }); }
  _removeProbe(id) { this._svc("remove_probe", { id }); }
  _setGrillTarget(t, b) {
    const d = {};
    if (t !== undefined) d.target = t === "" ? null : Number(t);
    if (b !== undefined && b !== "") d.band = Number(b);
    this._svc("set_grill_target", d);
  }
  _editEvent(id, ts, label) { this._svc("edit_event", { id, timestamp: ts, label }); this._editingEvent = null; }
  _deleteEvent(id) { this._svc("delete_event", { id }); this._editingEvent = null; }
  _applyItemPreset(probe, key) {
    const preset = (this._cook.item_presets || []).find((p) => p.key === key);
    const fields = { item: key };
    if (preset) {
      const t = this._isF((probe.readings || [])[0] || this._cook.grill_entity) ? preset.target_f : preset.target_c;
      if (t != null) fields.target = t;
    }
    this._updateProbe(probe.id, fields);
  }

  _build() {
    this._built = true;
    this.shadowRoot.innerHTML = `
      <style>
        :host{display:block;height:100%;overflow:auto;background:var(--primary-background-color,#111);
          color:var(--primary-text-color,#eee);font-family:var(--paper-font-body1_-_font-family,Roboto,system-ui,sans-serif);}
        .toolbar{position:sticky;top:0;z-index:5;display:flex;align-items:center;gap:4px;height:56px;
          padding:0 4px;padding-top:env(safe-area-inset-top);box-sizing:content-box;
          background:var(--app-header-background-color,var(--primary-color,#03a9f4));
          color:var(--app-header-text-color,#fff);border-bottom:var(--app-header-border-bottom,none);}
        .toolbar .title{font-size:20px;font-weight:400;margin-left:8px;}
        .menubtn{background:none;border:0;color:inherit;width:48px;height:48px;border-radius:50%;
          cursor:pointer;display:flex;align-items:center;justify-content:center;padding:0;}
        .menubtn:active{background:rgba(255,255,255,.15);}
        .wrap{max-width:1000px;margin:0 auto;padding:16px;box-sizing:border-box;}
        .top{display:flex;gap:12px;flex-wrap:wrap;margin-bottom:12px;}
        .stat{background:var(--card-background-color,#1c1c1c);border-radius:14px;padding:12px 16px;min-width:88px;
          box-shadow:var(--ha-card-box-shadow,0 2px 6px rgba(0,0,0,.3));}
        .stat .k{font-size:12px;opacity:.65;text-transform:uppercase;letter-spacing:.04em;}
        .stat .v{font-size:24px;font-weight:600;line-height:1.15;}
        .stat .v small{font-size:13px;opacity:.6;font-weight:400;}
        .stat.alert{outline:2px solid var(--error-color,#ff5252);}
        .row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:6px 0;}
        input,select{background:var(--card-background-color,#1c1c1c);border:1px solid var(--divider-color,#333);
          color:inherit;border-radius:10px;padding:9px 11px;font-size:14px;box-sizing:border-box;}
        input.grow{flex:1;min-width:140px;}
        .ghost{background:var(--card-background-color,#1c1c1c);color:inherit;border:1px solid var(--divider-color,#333);
          border-radius:10px;padding:9px 13px;cursor:pointer;font-size:14px;}
        .chip{border:0;border-radius:20px;padding:7px 13px;font-size:13px;cursor:pointer;color:#fff;}
        button.act{border:0;border-radius:10px;padding:10px 14px;font-size:14px;font-weight:600;color:#fff;cursor:pointer;}
        button.act:active{transform:translateY(1px);}
        .card{background:var(--card-background-color,#1c1c1c);border-radius:16px;padding:14px;margin:10px 0;
          box-shadow:var(--ha-card-box-shadow,0 2px 6px rgba(0,0,0,.3));}
        .chartbox{position:relative;}
        .legend{display:flex;flex-wrap:wrap;gap:6px 16px;margin:0 0 8px;font-size:14px;align-items:center;}
        .lg{display:flex;align-items:center;gap:6px;white-space:nowrap;}
        .lg .ln{width:18px;height:0;border-top:3px solid;flex:0 0 auto;}
        .lg .ln.dash{border-top-style:dashed;border-top-width:2px;}
        .lg b{font-size:18px;}
        .tip{position:absolute;pointer-events:none;background:var(--card-background-color,#1c1c1c);
          border:1px solid var(--divider-color,#444);border-radius:10px;padding:8px 10px;font-size:13px;
          box-shadow:0 4px 12px rgba(0,0,0,.4);white-space:nowrap;display:none;z-index:2;}
        .tip .tr{display:flex;align-items:center;gap:6px;} .tip .tt{opacity:.7;margin-bottom:4px;}
        h2{margin:20px 0 6px;font-size:14px;opacity:.8;font-weight:600;text-transform:uppercase;letter-spacing:.04em;}
        svg{width:100%;height:auto;display:block;}
        .muted{opacity:.6;} .err{color:var(--error-color,#ff5252);padding:8px 0;}
        .phead{display:flex;align-items:center;gap:8px;margin-bottom:8px;}
        .swatch{width:12px;height:12px;border-radius:50%;flex:0 0 auto;}
        .reads{display:flex;flex-direction:column;gap:4px;margin:6px 0;}
        .read{display:flex;align-items:center;gap:8px;font-size:14px;}
        .x{cursor:pointer;opacity:.6;} .link{color:var(--primary-color,#03a9f4);cursor:pointer;font-size:13px;}
        .ev{display:flex;align-items:center;gap:8px;font-size:13px;padding:3px 0;}
        .dot{width:9px;height:9px;border-radius:50%;flex:0 0 auto;}
        .editbox{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:4px 0;}
        .hr{height:1px;background:var(--divider-color,#333);margin:10px 0;opacity:.6;}
        .badge{font-size:12px;padding:2px 8px;border-radius:10px;background:rgba(255,255,255,.08);}
        /* --- phone: bigger text, fat touch targets, stacked controls --- */
        @media (max-width:640px){
          .wrap{padding:12px;}
          .stat{flex:1 1 42%;padding:14px 16px;}
          .stat .k{font-size:13px;} .stat .v{font-size:32px;}
          h2{font-size:15px;margin-top:22px;}
          button.act{flex:1 1 42%;padding:16px 10px;font-size:17px;border-radius:12px;}
          .chip{font-size:15px;padding:11px 16px;}
          .ghost{padding:13px 16px;font-size:16px;}
          input,select{font-size:16px;padding:13px;}  /* 16px stops iOS zoom-on-focus */
          input.grow{min-width:100%;}
          .read,.ev{font-size:16px;padding:6px 0;}
          .link{font-size:16px;padding:6px 4px;}       /* bigger tap target for edit/cancel */
          .x{font-size:20px;padding:4px;}
          .badge{font-size:14px;padding:4px 10px;}
          label.muted{font-size:14px;}
          .legend{font-size:15px;} .lg b{font-size:20px;} .tip{font-size:15px;}
        }
      </style>
      <div class="toolbar">
        <button class="menubtn" id="menuBtn" title="Menu" aria-label="Open Home Assistant menu">
          <svg viewBox="0 0 24 24" width="24" height="24" style="width:24px"><path fill="currentColor" d="M3,6H21V8H3V6M3,11H21V13H3V11M3,16H21V18H3V16Z"/></svg></button>
        <div class="title">Open Cook</div>
      </div>
      <div class="wrap">
        <div id="stats" class="top"></div>
        <h2>Grill</h2><div class="card" id="grillCard"></div>
        <h2>Items</h2><div id="probes"></div>
        <button class="ghost" id="addProbe">+ Add item / probe</button>
        <h2>Heat chart</h2><div class="card"><div id="legend" class="legend"></div>
          <div class="chartbox"><div id="chart"></div><div id="tip" class="tip"></div></div>
          <div class="row" style="justify-content:flex-end">
            <span class="muted" id="chartSince" style="font-size:13px;margin-right:auto"></span>
            <button class="ghost" id="chartRefresh">Refresh</button>
            <button class="ghost" id="chartAll">Show all</button>
            <button class="ghost" id="chartClear">Clear chart</button></div></div>
        <h2>Grill notes (shared)</h2>
        <div class="card">
          <div class="row"><input id="noteInput" class="grow" placeholder="Add a shared note (added wood, opened lid)…"/>
            <button class="ghost" id="noteAdd">Add note</button>
            <button class="ghost" id="resetBtn">Reset whole cook</button></div>
          <div id="notelog"></div>
        </div>
        <div id="err" class="err"></div>
      </div>`;
    const R = this.shadowRoot;
    R.getElementById("noteAdd").onclick = () => {
      const el = R.getElementById("noteInput");
      if (el.value.trim()) { this._note(el.value.trim()); el.value = ""; }
    };
    R.getElementById("noteInput").onkeydown = (e) => { if (e.key === "Enter") R.getElementById("noteAdd").onclick(); };
    R.getElementById("resetBtn").onclick = () => this._reset();
    R.getElementById("addProbe").onclick = () => this._addProbe();
    R.getElementById("menuBtn").onclick = () => this._toggleMenu();
    R.getElementById("chartClear").onclick = () => this._svc("clear_chart");
    R.getElementById("chartAll").onclick = () => this._svc("clear_chart", { show_all: true });
    R.getElementById("chartRefresh").onclick = () => this._loadHistory().then(() => this._renderChart());
  }

  _render() {
    if (!this._built || !this._cook) return;
    this._paintLive(); this._renderGrill(); this._renderProbes(); this._renderNotes(); this._renderChart();
  }

  _paintLive() {
    if (!this._built || !this._cook) return;
    const c = this._cook; const cells = [];
    if (c.grill_entity) {
      const v = this._val(c.grill_entity);
      cells.push({ k: "Grill", v: fmtNum(v), u: this._unit(c.grill_entity), alert: c.grill_alert && c.grill_alert !== "ok" });
    }
    cells.push({ k: "Cook time", v: c.overall_elapsed_min || 0, u: "min" });
    const n = (c.probes || []).filter((p) => p.started_at).length;
    cells.push({ k: "Items", v: n ? `${n} cooking` : "Idle", u: "" });
    this.shadowRoot.getElementById("stats").innerHTML = cells.map((x) =>
      `<div class="stat ${x.alert ? "alert" : ""}"><div class="k">${esc(x.k)}</div>
        <div class="v">${esc(x.v)}<small> ${esc(x.u)}</small></div></div>`).join("");
    // live per-item elapsed + reading values without clobbering inputs
    (c.probes || []).forEach((p) => {
      const se = this.shadowRoot.getElementById(`status_${p.id}`);
      if (se) se.textContent = p.started_at ? `Cooking · ${Math.floor((Date.now() / 1000 - p.started_at) / 60)} min` : "Not started";
      (p.readings || []).forEach((eid, i) => {
        const rv = this.shadowRoot.getElementById(`rv_${p.id}_${i}`);
        if (rv) rv.textContent = fmtNum(this._val(eid));
      });
    });
    // legend values tick every second too (the chart itself redraws with history)
    this.shadowRoot.querySelectorAll("[data-lgv]").forEach((el) => { el.textContent = fmtNum(this._val(el.dataset.lgv)); });
  }

  _renderGrill() {
    const c = this._cook; const unit = this._unit(c.grill_entity);
    const presets = (c.grill_presets || []).map((p) =>
      `<button class="chip" style="background:#455a64" data-gp="${p.key}">${esc(p.label)}</button>`).join(" ");
    const entOpts = ['<option value="">— none —</option>'].concat(
      this._tempEntities().map((e) =>
        `<option value="${e}" ${e === c.grill_entity ? "selected" : ""}>${esc(this._st(e) ? this._st(e).attributes.friendly_name || e : e)}</option>`)).join("");
    const box = this.shadowRoot.getElementById("grillCard");
    const hasGrill = !!c.grill_entity;
    box.innerHTML = `
      <div class="row"><label class="muted">Grill sensor</label>
        <select id="gEntity" class="grow">${entOpts}</select></div>
      ${hasGrill ? `
      <div class="row"><b style="font-size:22px">${fmtNum(this._val(c.grill_entity))}</b>
        <span class="muted">${esc(unit)}</span>
        ${c.grill_alert && c.grill_alert !== "ok" ? `<span class="badge" style="color:var(--error-color,#ff5252)">drift ${esc(c.grill_alert)}</span>` : ""}</div>
      <div class="row">
        <label class="muted">Target</label>
        <input id="gTarget" type="number" step="1" style="width:100px" value="${c.grill_target != null ? c.grill_target : ""}"/>
        <label class="muted">± band</label>
        <input id="gBand" type="number" step="1" style="width:76px" value="${c.grill_band != null ? c.grill_band : ""}"/>
        <button class="ghost" id="gClear">Clear</button></div>
      <div class="row">${presets}</div>`
      : `<div class="muted">No grill sensor selected — pick one above, or just use probes.</div>`}`;
    box.querySelector("#gEntity").onchange = (e) => this._svc("set_grill_entity", { entity: e.target.value || null });
    if (hasGrill) {
      box.querySelector("#gTarget").onchange = (e) => this._setGrillTarget(e.target.value, box.querySelector("#gBand").value);
      box.querySelector("#gBand").onchange = (e) => this._setGrillTarget(undefined, e.target.value);
      box.querySelector("#gClear").onclick = () => this._setGrillTarget("");
      box.querySelectorAll("[data-gp]").forEach((btn) => btn.onclick = () => {
        const p = (c.grill_presets || []).find((x) => x.key === btn.dataset.gp);
        this._setGrillTarget(this._isF(c.grill_entity) ? p.target_f : p.target_c);
      });
    }
  }

  _renderProbes() {
    const c = this._cook; const box = this.shadowRoot.getElementById("probes");
    const tempOpts = this._tempEntities(); box.innerHTML = "";
    for (const p of c.probes || []) {
      const primary = (p.readings || [])[0];
      const unit = primary ? this._unit(primary) : this._unit(c.grill_entity);
      const items = (c.item_presets || []).map((it) =>
        `<option value="${it.key}" ${it.key === p.item ? "selected" : ""}>${esc(it.label)}</option>`).join("");
      const reads = (p.reading_values || []).map((r, i) =>
        `<div class="read"><span class="swatch" style="background:${p.color}"></span><span>${esc(r.name)}</span>
          <b id="rv_${p.id}_${i}">${esc(fmtNum(r.value))}</b><span class="muted">${esc(r.unit || "")}</span>
          <span class="x" data-rmread="${p.id}|${esc(r.entity)}" title="remove reading">✕</span></div>`).join("")
        || `<div class="muted">No readings — add a sensor below.</div>`;
      const addOpts = ['<option value="">+ add reading…</option>'].concat(
        tempOpts.filter((e) => !(p.readings || []).includes(e)).map((e) =>
          `<option value="${e}">${esc(this._st(e) ? this._st(e).attributes.friendly_name || e : e)}</option>`)).join("");
      const actions = (c.quick_events || []).map((e) =>
        `<button class="act" style="background:${p.color}" data-ev="${p.id}|${e.key}">${esc(e.label)}</button>`).join(" ");
      const evlog = (p.events || []).slice().reverse().map((ev) => this._eventRow(ev, p.color)).join("")
        || `<div class="muted" style="font-size:13px">No actions yet.</div>`;
      const card = document.createElement("div"); card.className = "card";
      card.innerHTML = `
        <div class="phead"><span class="swatch" style="background:${p.color}"></span>
          <input class="grow" data-name="${p.id}" value="${esc(p.name)}"/>
          <span class="badge" id="status_${p.id}">${p.started_at ? `Cooking · ${p.elapsed_min} min` : "Not started"}</span>
          <span class="x" data-rmprobe="${p.id}" title="remove item">✕</span></div>
        <div class="row"><label class="muted">Item</label><select data-item="${p.id}">${items}</select>
          <label class="muted">Target</label>
          <input type="number" step="1" style="width:92px" data-target="${p.id}" value="${p.target != null ? p.target : ""}"/>
          <span class="muted">${esc(unit)}</span>
          ${p.target_reached_at ? '<span style="color:var(--success-color,#4caf50)">✓ reached</span>' : ""}</div>
        <div class="reads">${reads}</div>
        <div class="row"><select data-addread="${p.id}">${addOpts}</select></div>
        <div class="hr"></div>
        <div class="row">${actions}<button class="ghost" data-resetitem="${p.id}">Reset item</button></div>
        <div data-evlog="${p.id}">${evlog}</div>`;
      box.appendChild(card);
    }
    const q = (s) => box.querySelectorAll(s);
    q("[data-name]").forEach((el) => el.onchange = () => this._updateProbe(el.dataset.name, { name: el.value }));
    q("[data-item]").forEach((el) => el.onchange = () => this._applyItemPreset((c.probes || []).find((x) => x.id === el.dataset.item), el.value));
    q("[data-target]").forEach((el) => el.onchange = () => this._updateProbe(el.dataset.target, { target: el.value === "" ? null : Number(el.value) }));
    q("[data-rmprobe]").forEach((el) => el.onclick = () => this._removeProbe(el.dataset.rmprobe));
    q("[data-resetitem]").forEach((el) => el.onclick = () => this._resetItem(el.dataset.resetitem));
    q("[data-ev]").forEach((el) => el.onclick = () => { const [pid, key] = el.dataset.ev.split("|"); this._itemEvent(pid, key); });
    q("[data-rmread]").forEach((el) => el.onclick = () => {
      const [pid, ent] = el.dataset.rmread.split("|");
      const probe = (c.probes || []).find((x) => x.id === pid);
      this._updateProbe(pid, { readings: (probe.readings || []).filter((r) => r !== ent) });
    });
    q("[data-addread]").forEach((el) => el.onchange = () => {
      if (!el.value) return;
      const probe = (c.probes || []).find((x) => x.id === el.dataset.addread);
      this._updateProbe(el.dataset.addread, { readings: [...(probe.readings || []), el.value] });
    });
    this._wireEventRows(box);
  }

  _eventRow(ev, color) {
    if (this._editingEvent === ev.id) {
      return `<div class="editbox" data-editrow="${ev.id}"><span class="dot" style="background:${color || ev.color || "#999"}"></span>
        <input type="datetime-local" data-ets value="${toLocalInput(ev.ts)}"/>
        <input class="grow" data-elabel value="${esc(ev.label)}"/>
        <button class="ghost" data-save="${ev.id}">Save</button>
        <button class="ghost" data-del="${ev.id}">Delete</button><span class="link" data-cancel>Cancel</span></div>`;
    }
    return `<div class="ev"><span class="dot" style="background:${color || ev.color || "#999"}"></span>
      <span>${esc(ev.label)}</span><span class="muted">· ${fmtTime(ev.ts)}</span>
      <span class="link" data-edit="${ev.id}">edit</span></div>`;
  }

  _wireEventRows(root) {
    root.querySelectorAll("[data-edit]").forEach((el) => el.onclick = () => { this._editingEvent = el.dataset.edit; this._render(); });
    const cancel = root.querySelector("[data-cancel]");
    if (cancel) cancel.onclick = () => { this._editingEvent = null; this._render(); };
    root.querySelectorAll("[data-save]").forEach((el) => el.onclick = () => {
      const r = root.querySelector(`[data-editrow="${el.dataset.save}"]`);
      const ts = new Date(r.querySelector("[data-ets]").value).getTime() / 1000;
      this._editEvent(el.dataset.save, isNaN(ts) ? undefined : ts, r.querySelector("[data-elabel]").value);
    });
    root.querySelectorAll("[data-del]").forEach((el) => el.onclick = () => this._deleteEvent(el.dataset.del));
  }

  _renderNotes() {
    const c = this._cook; const box = this.shadowRoot.getElementById("notelog");
    box.innerHTML = (c.notes || []).length
      ? c.notes.slice().reverse().map((ev) => this._eventRow(ev, ev.color)).join("")
      : `<div class="muted" style="font-size:13px">No shared notes yet.</div>`;
    this._wireEventRows(box);
  }

  _seriesName(eid) { const st = this._st(eid); return (st && st.attributes.friendly_name) || eid; }

  _renderChart() {
    if (!this._cook) return;
    const c = this._cook; const R = this.shadowRoot;
    const host = R.getElementById("chart"), legend = R.getElementById("legend"), tip = R.getElementById("tip");
    // Responsive: on a phone use a taller, "zoomed-in" viewBox with bigger fonts
    // so axis numbers and markers stay legible once the SVG scales to screen width.
    const narrow = (this.clientWidth || window.innerWidth || 1000) < 640;
    const W = narrow ? 480 : 960, H = narrow ? 440 : 360;
    const fAxis = narrow ? 15 : 10, fMark = narrow ? 13 : 9, fEnd = narrow ? 17 : 12;
    const ml = narrow ? 40 : 46, mr = narrow ? 66 : 70, mt = 18, mb = narrow ? 30 : 26;  // right margin holds the end labels
    const ticks = narrow ? 5 : 6, wScale = narrow ? 1.6 : 1;
    const itemLabel = (p) => { const it = (c.item_presets || []).find((x) => x.key === p.item); return it && p.item !== "custom" ? it.label : ""; };

    const series = [];
    if (c.grill_entity) series.push({ id: c.grill_entity, name: "Grill", color: "#fb8c00", width: 2 * wScale, dash: false,
      pts: (this._history[c.grill_entity] || []).slice() });
    for (const p of c.probes || []) (p.readings || []).forEach((eid, i) => {
      const il = itemLabel(p);
      series.push({ id: eid, name: i === 0 ? (il && il !== p.name ? `${p.name} · ${il}` : p.name) : `${p.name} · ${this._seriesName(eid)}`,
        color: p.color, width: (i === 0 ? 2.5 : 1.2) * wScale, dash: i > 0, pts: (this._history[eid] || []).slice(),
        target: i === 0 ? p.target : null });
    });
    const now = Date.now();
    for (const s of series) {
      s.pts.sort((a, b) => a.t - b.t);
      s.now = this._val(s.id); s.unit = this._unit(s.id);
      if (s.now != null && plausible(s.now)) s.pts.push({ t: now, v: s.now });
    }
    const since = c.chart_since ? c.chart_since * 1000 : null;
    if (since) for (const s of series) s.pts = s.pts.filter((p) => p.t >= since);
    const sinceEl = this.shadowRoot.getElementById("chartSince");
    if (sinceEl) sinceEl.textContent = since ? `Showing since ${fmtTime(c.chart_since)}` : "";
    const allBtn = this.shadowRoot.getElementById("chartAll");
    if (allBtn) allBtn.style.display = since ? "" : "none";
    // Legend: what each line is, with its live value (the "where am I now" answer).
    legend.innerHTML = series.map((s) => `<span class="lg"><span class="ln ${s.dash ? "dash" : ""}" style="border-color:${s.color}"></span>
      ${esc(s.name)} <b data-lgv="${esc(s.id)}" style="color:${s.color}">${esc(fmtNum(s.now))}</b><span class="muted">${esc(s.unit)}</span>
      ${s.target != null ? `<span class="muted">→ ${esc(fmtNum(s.target))}</span>` : ""}</span>`).join("");
    const all = series.flatMap((s) => s.pts);
    if (!all.length) { host.innerHTML = `<div class="muted" style="padding:24px;text-align:center">Waiting for temperature history…</div>`; tip.style.display = "none"; return; }

    const band = c.grill_target != null && c.grill_band != null ? c.grill_band : null;
    const targets = [];
    if (c.grill_target != null) targets.push({ v: c.grill_target, color: "#fb8c00", label: `Grill target ${fmtNum(c.grill_target)}${band != null ? ` ±${fmtNum(band)}` : ""}` });
    (c.probes || []).forEach((p) => { if (p.target != null) targets.push({ v: p.target, color: p.color, label: `${itemLabel(p) || p.name} done ${fmtNum(p.target)}` }); });
    const markers = [];
    for (const p of c.probes || []) for (const ev of p.events || [])
      markers.push({ ts: ev.ts, color: p.color, label: narrow ? ev.label : `${p.name} · ${ev.label}` });
    for (const ev of c.notes || []) markers.push({ ts: ev.ts, color: ev.color || "#9e9e9e", label: ev.label });
    markers.sort((a, b) => a.ts - b.ts);

    const starts = (c.probes || []).filter((p) => p.started_at).map((p) => p.started_at * 1000);
    let t0 = Math.min(...(starts.length ? starts : [now]), ...all.map((p) => p.t));
    if (since) t0 = Math.max(t0, Math.min(since, now - 60000));
    const t1 = Math.max(now, ...all.map((p) => p.t));
    // y-scale from the steady readings (brief dropouts ignored) plus targets / band, snapped to round ticks.
    const steady = series.flatMap((s) => steadyValues(s.pts));
    const scaleVals = (steady.length ? steady : all.map((p) => p.v)).concat(targets.map((t) => t.v));
    if (band != null) scaleVals.push(c.grill_target - band, c.grill_target + band);
    let vmin = Math.min(...scaleVals), vmax = Math.max(...scaleVals);
    const pad = Math.max(2, (vmax - vmin) * 0.05); vmin -= pad; vmax += pad;
    const step = niceStep(vmax - vmin, ticks);
    vmin = Math.floor(vmin / step) * step; vmax = Math.ceil(vmax / step) * step;
    const pw = W - ml - mr, ph = H - mt - mb;
    const X = (t) => ml + ((t - t0) / Math.max(1, t1 - t0)) * pw;
    const Y = (v) => mt + (1 - (v - vmin) / Math.max(1e-6, vmax - vmin)) * ph;
    const path = (pts) => pts.length ? "M" + pts.map((p) => `${X(p.t).toFixed(1)},${Y(p.v).toFixed(1)}`).join(" L") : "";

    let g = "";
    for (let v = vmin; v <= vmax + step / 2; v += step) { const y = Y(v);
      g += `<line x1="${ml}" y1="${y}" x2="${W - mr}" y2="${y}" stroke="var(--divider-color,#333)" stroke-width="0.5"/>
        <text x="${ml - 5}" y="${y + fAxis / 3}" text-anchor="end" font-size="${fAxis}" fill="var(--secondary-text-color,#999)">${fmtNum(v)}</text>`; }
    for (const t of timeTicks(t0, t1, narrow ? 4 : 7)) { const x = X(t);
      g += `<line x1="${x}" y1="${mt}" x2="${x}" y2="${H - mb}" stroke="var(--divider-color,#333)" stroke-width="0.5" opacity="0.5"/>
        <text x="${x}" y="${H - 8}" text-anchor="middle" font-size="${fAxis}" fill="var(--secondary-text-color,#999)">${fmtTime(t / 1000)}</text>`; }
    let tl = "";
    if (band != null) { const y1 = Y(c.grill_target + band), y2 = Y(c.grill_target - band);
      tl += `<rect x="${ml}" y="${Math.min(y1, y2)}" width="${pw}" height="${Math.abs(y2 - y1)}" fill="#fb8c00" opacity="0.10"/>`; }
    for (const t of targets) { const y = Y(t.v);
      tl += `<line x1="${ml}" y1="${y}" x2="${W - mr}" y2="${y}" stroke="${t.color}" stroke-width="${1 * wScale}" stroke-dasharray="4 4" opacity="0.8"/>
        <text x="${ml + 4}" y="${y - 3}" font-size="${fMark}" fill="${t.color}" opacity="0.9">${esc(t.label)}</text>`; }
    // markers with staggered label rows so they don't overlap on a narrow chart
    let mk = ""; let mi = 0;
    for (const ev of markers) { const x = X(ev.ts * 1000); if (x < ml || x > W - mr) continue;
      const ly = mt + fMark + (mi % 3) * (fMark + 2); mi++;
      const anchor = x > W - mr - 60 ? "end" : "start"; const dx = anchor === "end" ? -3 : 3;
      mk += `<line x1="${x}" y1="${mt}" x2="${x}" y2="${H - mb}" stroke="${ev.color}" stroke-width="${1.2 * wScale}" stroke-dasharray="3 3" opacity="0.6"/>
        <text x="${x + dx}" y="${ly}" text-anchor="${anchor}" font-size="${fMark}" fill="${ev.color}">${esc(ev.label)}</text>`; }
    const lines = series.map((s) => `<path d="${path(s.pts)}" fill="none" stroke="${s.color}" stroke-width="${s.width}" ${s.dash ? 'stroke-dasharray="4 3"' : ""} stroke-linejoin="round"/>`).join("");
    // Current value at the end of each line, nudged apart so labels never overlap.
    const ends = series.filter((s) => s.now != null).map((s) => ({ s, y: Math.min(Math.max(Y(s.now), mt + fEnd / 2), H - mb) }))
      .sort((a, b) => a.y - b.y);
    for (let i = 1; i < ends.length; i++) ends[i].y = Math.max(ends[i].y, ends[i - 1].y + fEnd + 2);
    for (let i = ends.length - 1; i >= 0; i--) {
      const maxY = i === ends.length - 1 ? H - mb : ends[i + 1].y - fEnd - 2;
      if (ends[i].y > maxY) ends[i].y = maxY;
    }
    const endLbl = ends.map(({ s, y }) => { const vy = Math.min(Math.max(Y(s.now), mt), H - mb);
      return `<circle cx="${W - mr}" cy="${vy}" r="${3 * wScale}" fill="${s.color}"/>
        <text x="${W - mr + 6}" y="${y + fEnd / 3}" font-size="${fEnd}" font-weight="700" fill="${s.color}">${fmtNum(s.now)}${esc(s.unit.replace(/\s/g, ""))}</text>`; }).join("");
    host.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" style="touch-action:pan-y">
      ${g}<svg x="${ml}" y="${mt}" width="${pw}" height="${ph}" viewBox="${ml} ${mt} ${pw} ${ph}" overflow="hidden">${tl}${mk}${lines}</svg>${endLbl}
      <line id="xhair" x1="0" y1="${mt}" x2="0" y2="${H - mb}" stroke="var(--primary-text-color,#eee)" stroke-width="${wScale}" opacity="0.5" visibility="hidden"/>
      <rect id="hit" x="${ml}" y="${mt}" width="${pw}" height="${ph}" fill="transparent"/></svg>`;

    // Hover / touch read-out: nearest reading of every line at the pointer's time.
    // (Nested <svg> above clips readings that fall off the scale; no clipPath id to resolve in the shadow DOM.)
    const svg = host.querySelector("svg"), xhair = svg.querySelector("#xhair"), hit = svg.querySelector("#hit");
    const nearest = (pts, t) => { let lo = 0, hi = pts.length - 1;
      while (lo < hi) { const m = (lo + hi) >> 1; if (pts[m].t < t) lo = m + 1; else hi = m; }
      return lo > 0 && Math.abs(pts[lo - 1].t - t) < Math.abs(pts[lo].t - t) ? pts[lo - 1] : pts[lo]; };
    const show = (sx) => {
      const x = Math.min(Math.max(sx, ml), W - mr), t = t0 + ((x - ml) / pw) * (t1 - t0);
      xhair.setAttribute("x1", x); xhair.setAttribute("x2", x); xhair.setAttribute("visibility", "visible");
      const rows = series.filter((s) => s.pts.length).map((s) => { const p = nearest(s.pts, t);
        return `<div class="tr"><span class="swatch" style="background:${s.color}"></span>${esc(s.name)} <b>${esc(fmtNum(p.v))}</b><span class="muted">${esc(s.unit)}</span></div>`; }).join("");
      tip.innerHTML = `<div class="tt">${fmtTime(t / 1000)}</div>${rows}`; tip.style.display = "block";
      const box = host.getBoundingClientRect(), px = (x / W) * box.width;
      const left = px + 12 + tip.offsetWidth > box.width ? px - 12 - tip.offsetWidth : px + 12;
      tip.style.left = `${Math.max(0, left)}px`; tip.style.top = "8px";
      this._hoverX = x;
    };
    const toSvgX = (e) => { const r = svg.getBoundingClientRect(); return ((e.clientX - r.left) / r.width) * W; };
    hit.addEventListener("pointermove", (e) => show(toSvgX(e)));
    hit.addEventListener("pointerdown", (e) => show(toSvgX(e)));
    const hide = () => { xhair.setAttribute("visibility", "hidden"); tip.style.display = "none"; this._hoverX = null; };
    // Mouse: hide on leave. Touch: leave fires on lift, so keep the read-out up for a few seconds.
    hit.addEventListener("pointerleave", (e) => { clearTimeout(this._tipTimer);
      if (e.pointerType === "mouse") hide(); else this._tipTimer = setTimeout(hide, 4000); });
    if (this._hoverX != null) show(this._hoverX); else tip.style.display = "none";  // survive the 20 s redraw
  }
}

customElements.define("open-cook-panel", OpenCookPanel);
