/* VOI MQTT Static Remote Configurator — GitHub Pages SPA (Zero Backend) */
(function () {
  "use strict";

  const STORAGE_KEY = "voi_mqtt_static_cfg_v1";

  const state = {
    page: "overview",
    symTab: "1d",
    port: 1,
    status: null,
    scans: [],
    logs: [],
    syncedPages: new Set(),
    values: {},
    dfmSteps: [],
    dfmTestInput: "65756931199",
  };

  function $(id) { return document.getElementById(id); }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function toast(msg, kind = "info") {
    const el = document.createElement("div");
    el.className = `toast toast-${kind}`;
    el.textContent = msg;
    $("toast-container").appendChild(el);
    setTimeout(() => el.remove(), 3500);
  }

  function asciiToHex(input) {
    if (!input) return "";
    let out = "";
    for (let i = 0; i < input.length; i++) {
      if (input[i] === "%" && i + 2 < input.length && /^[0-9a-fA-F]{2}$/.test(input.slice(i + 1, i + 3))) {
        out += input.slice(i + 1, i + 3).toUpperCase();
        i += 2;
      } else {
        out += input.charCodeAt(i).toString(16).toUpperCase().padStart(2, "0");
      }
    }
    return out;
  }

  function hexToAscii(hex) {
    if (!hex || hex.length % 2 !== 0) return "";
    let out = "";
    for (let i = 0; i < hex.length; i += 2) {
      const code = parseInt(hex.slice(i, i + 2), 16);
      if (code >= 32 && code <= 126) out += String.fromCharCode(code);
      else out += "%" + hex.slice(i, i + 2).toUpperCase();
    }
    return out;
  }

  function getVal(pid, attr, defVal = "") {
    return (state.values[pid] && state.values[pid][attr] !== undefined)
      ? state.values[pid][attr]
      : String(defVal);
  }

  function setValLocal(pid, attr, val) {
    if (!state.values[pid]) state.values[pid] = {};
    state.values[pid][attr] = String(val);
  }

  function isController() {
    return !!(state.status && state.status.brokerConnected && state.status.isController);
  }

  // ---------------- Non-Secret Config Persistence (localStorage; NEVER password) ----------------
  function loadSavedConfig() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) return JSON.parse(raw);
    } catch (_) {}
    return {
      host: "",
      port: 8084,
      path: "/mqtt",
      username: "",
      operator: "",
      mode: "default",
      topicBase: "icdm-tcp",
      pubTopicTemplate: "port{port}/rx",
      subTopicTemplate: "port{port}/tx",
      spbGroup: "Pepperl-Fuchs",
      spbNode: "DeviceMaster",
      timeoutSec: 5,
    };
  }

  function saveNonSecretConfig(cfg) {
    try {
      const safe = {
        host: cfg.host,
        port: cfg.port,
        path: cfg.path,
        username: cfg.username,
        operator: cfg.operator,
        mode: cfg.mode,
        topicBase: cfg.topicBase,
        pubTopicTemplate: cfg.pubTopicTemplate,
        subTopicTemplate: cfg.subTopicTemplate,
        spbGroup: cfg.spbGroup,
        spbNode: cfg.spbNode,
        timeoutSec: cfg.timeoutSec,
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(safe));
    } catch (_) {}
  }

  // ---------------- MQTT Client Instance ----------------
  const mqttClient = new window.VoiMqttClient({
    onStatus: (st) => {
      state.status = st;
      if (st.brokerConnected) {
        $("connect-modal").classList.add("hidden");
        $("close-connect-modal").classList.remove("hidden");
      }
      updateChrome();
      if (state.page === "overview" || state.page === "product" || state.page === "actions") {
        renderPage();
      }
    },
    onScan: (scan) => {
      state.scans.unshift(scan);
      if (state.scans.length > 200) state.scans.pop();
      showScanTicker(scan);
      $("nav-scan-count").textContent = state.scans.length;
      if (state.page === "results" || state.page === "matchcode" || state.page === "overview") {
        renderPage();
      }
    },
    onLog: (entry) => {
      state.logs.push(entry);
      if (state.logs.length > 200) state.logs.shift();
      if (state.page === "cli") appendCliLog(entry);
    },
    onLockEvent: (ev) => {
      if (ev.kind === "claimed") {
        toast(`Controller lock acquired (${ev.holder.operator})`, "ok");
      } else if (ev.kind === "takeover") {
        toast(`Forced takeover successful — you are now Controller`, "ok");
      } else if (ev.kind === "released") {
        toast("Released control — switched to Monitor (Read-Only) mode", "info");
      } else if (ev.kind === "stepped_down") {
        toast(`Control taken over by ${ev.holder.operator} — now in Monitor (Read-Only) mode`, "err");
      }
      updateChrome();
      renderPage();
    },
  });

  // ---------------- Actions via MQTT Client ----------------
  async function sendCmd(command, permanent = false) {
    if (!isController()) {
      toast("Monitor (Read-Only) mode — click Take Control to edit.", "err");
      return { ok: false };
    }
    const res = await mqttClient.sendCommand(state.port, command, permanent);
    if (res.ok) toast(`Sent: ${command}`, "ok");
    else toast(res.error || `Command failed (${res.status}): ${command}`, "err");
    return res;
  }

  async function triggerRaw(payload) {
    if (!isController()) {
      toast("Monitor (Read-Only) mode — click Take Control to trigger.", "err");
      return;
    }
    try {
      await mqttClient.sendRawTrigger(state.port, payload);
      toast(`Published raw trigger: ${payload}`, "ok");
    } catch (e) {
      toast(e.message, "err");
    }
  }

  async function syncGroup(group, silent = false) {
    if (!isController()) {
      if (!silent) toast("Take Control first to query settings from VOI.", "info");
      return;
    }
    if (!silent) toast(`Syncing ${group} from Port ${state.port}...`, "info");
    const res = await mqttClient.syncGroup(state.port, group);
    if (res.values) {
      Object.entries(res.values).forEach(([pid, attrs]) => {
        state.values[pid] = { ...(state.values[pid] || {}), ...attrs };
      });
    }
    state.syncedPages.add(`${state.port}:${group}`);
    if (!silent) {
      if (res.errors?.length) toast(`Synced with ${res.errors.length} timeout/error(s)`, "err");
      else toast(`Synced ${group} from Port ${state.port}`, "ok");
    }
    renderPage();
  }

  async function doSaveSettings() {
    if (!isController()) return toast("Monitor (Read-Only) mode — click Take Control first.", "err");
    toast(`Saving settings to non-volatile memory on Port ${state.port}...`, "info");
    const res = await mqttClient.saveSettingsOnDevice(state.port);
    if (res.ok) toast("Settings saved to non-volatile memory (@CUSSAV)", "ok");
    else toast(res.error || "Save failed", "err");
    if (state.page === "actions") renderPage();
  }

  // ---------------- Chrome / Top Bar / Lock Banner ----------------
  function showScanTicker(scan) {
    const ticker = $("scan-ticker");
    ticker.classList.remove("hidden");
    $("ticker-port").textContent = `P${scan.port}`;
    $("ticker-value").textContent = scan.data;
    $("ticker-time").textContent = scan.time;
    ticker.classList.remove("flash-highlight");
    void ticker.offsetWidth;
    ticker.classList.add("flash-highlight");
  }

  function updateChrome() {
    const st = state.status;
    if (!st) return;

    const pBroker = $("pill-broker");
    pBroker.className = st.brokerConnected ? "pill pill-ok" : "pill pill-err";
    pBroker.textContent = st.brokerConnected ? "Broker: Connected" : "Broker: Offline";

    const pGw = $("pill-gateway");
    if (st.gatewayOnline === true) {
      pGw.className = "pill pill-ok hide-xs";
      pGw.textContent = "ICDM: Online";
    } else if (st.gatewayOnline === false) {
      pGw.className = "pill pill-err hide-xs";
      pGw.textContent = "ICDM: Offline";
    } else {
      pGw.className = "pill pill-neutral hide-xs";
      pGw.textContent = "ICDM: Waiting";
    }

    const pMode = $("pill-mode");
    pMode.textContent = st.config?.mode === "sparkplug" ? "Sparkplug B" : "MQTT JSON";

    // Port selector
    const count = st.portCount || 4;
    const sel = $("port-select");
    if (sel.options.length !== count) {
      sel.innerHTML = "";
      for (let i = 1; i <= count; i++) {
        const opt = document.createElement("option");
        opt.value = String(i);
        opt.textContent = `Port ${i}`;
        sel.appendChild(opt);
      }
      sel.value = String(state.port);
    }

    const dirty = !!(st.dirtyPorts && st.dirtyPorts[state.port]);
    $("dirty-dot").classList.toggle("hidden", !dirty);

    // Controller / Monitor Lock Banner
    const banner = $("lock-banner");
    const badge = $("lock-badge");
    const text = $("lock-text");
    const btnClaim = $("btn-claim-control");
    const btnForce = $("btn-force-takeover");
    const btnRelease = $("btn-release-control");

    if (!st.brokerConnected) {
      banner.classList.add("hidden");
      document.body.classList.add("monitor-mode");
      return;
    }

    banner.classList.remove("hidden");
    btnClaim.classList.add("hidden");
    btnForce.classList.add("hidden");
    btnRelease.classList.add("hidden");

    if (st.isController) {
      document.body.classList.remove("monitor-mode");
      banner.className = "lock-banner lock-controller";
      badge.textContent = "CONTROLLER";
      text.textContent = `Active Controller: ${st.config?.operator || st.clientId} (Write enabled)`;
      btnRelease.classList.remove("hidden");
    } else if (st.lockHolder && st.lockHolder.clientId) {
      document.body.classList.add("monitor-mode");
      banner.className = "lock-banner lock-occupied";
      badge.textContent = "MONITOR (READ-ONLY)";
      text.textContent = `Controlled by ${st.lockHolder.operator || st.lockHolder.clientId} — Live barcode scans active`;
      btnForce.classList.remove("hidden");
    } else {
      document.body.classList.add("monitor-mode");
      banner.className = "lock-banner lock-free";
      badge.textContent = "MONITOR (READ-ONLY)";
      text.textContent = "No active controller — Live barcode scans active";
      btnClaim.classList.remove("hidden");
    }
  }

  // ---------------- Page Router ----------------
  function renderPage() {
    const c = $("page-container");
    switch (state.page) {
      case "overview": c.innerHTML = renderOverview(); bindOverview(); break;
      case "results": c.innerHTML = renderResults(); bindResults(); break;
      case "symbologies": c.innerHTML = renderSymbologies(); bindSymbologies(); break;
      case "trigger": c.innerHTML = renderTrigger(); bindTrigger(); break;
      case "performance": c.innerHTML = renderPerformance(); bindPerformance(); break;
      case "roi": c.innerHTML = renderRoi(); bindRoi(); break;
      case "formatting": c.innerHTML = renderFormatting(); bindFormatting(); break;
      case "matchcode": c.innerHTML = renderMatchCode(); bindMatchCode(); break;
      case "system": c.innerHTML = renderSystem(); bindSystem(); break;
      case "actions": c.innerHTML = renderActions(); bindActions(); break;
      case "cli": c.innerHTML = renderCli(); bindCli(); break;
      case "product": c.innerHTML = renderProduct(); bindProduct(); break;
    }
  }

  function roAttr() { return isController() ? "" : "disabled"; }

  // 1. OVERVIEW
  function renderOverview() {
    const st = state.status || {};
    const cfg = st.config || loadSavedConfig();
    const gw = st.gatewayInfo || {};
    const dev = (st.deviceInfoByPort || {})[state.port] || {};
    const lockText = st.isController
      ? `You (${cfg.operator || st.clientId})`
      : (st.lockHolder?.operator || "None (Free)");

    return `
      <div class="page-header">
        <div>
          <h1>Overview & MQTT Connection</h1>
          <p>Pure static HTML/JS &rarr; EMQX WSS (<code>${esc(cfg.host || "not configured")}:${esc(cfg.port || 8084)}</code>) &rarr; ICDM-RX/TCP</p>
        </div>
        <div class="page-actions">
          <button class="btn btn-secondary" id="btn-ov-broker">Broker Settings</button>
          <button class="btn btn-secondary controller-only" id="btn-query-voi" ${roAttr()}>Query VOI (QRYSYS)</button>
          ${st.brokerConnected
            ? `<button class="btn btn-danger" id="btn-broker-toggle">Disconnect</button>`
            : `<button class="btn btn-primary" id="btn-broker-toggle">Connect</button>`}
        </div>
      </div>

      ${st.lastError ? `<div class="alert alert-warn"><strong>Broker notice:</strong> ${esc(st.lastError)}</div>` : ""}

      <div class="grid-2">
        <div class="card">
          <div class="card-title">
            <span>ICDM-RX/TCP Gateway</span>
            <span class="pill ${st.gatewayOnline ? "pill-ok" : "pill-neutral"}">${st.gatewayOnline ? "Online" : "Waiting"}</span>
          </div>
          <div class="table-wrap">
            <table>
              <tr><th>Client ID</th><td>${esc(gw.clientID || "—")}</td></tr>
              <tr><th>MAC Address</th><td><code>${esc(gw.MAC || "—")}</code></td></tr>
              <tr><th>Active Ports</th><td>${esc(gw.ports || st.portCount || 4)}</td></tr>
              <tr><th>Selected Port</th><td><strong>Port ${state.port}</strong></td></tr>
              <tr><th>Active Controller</th><td>${esc(lockText)}</td></tr>
              <tr><th>VOI Product</th><td>${esc(dev["Product Name"] || dev.ProductName || "Click Query VOI")}</td></tr>
            </table>
          </div>
        </div>

        <div class="card">
          <div class="card-title">
            <span>Live Barcode Stream (Multi-Subscriber)</span>
            <button class="btn btn-secondary btn-sm controller-only" id="btn-soft-trigger" ${roAttr()}>SCNTRG1</button>
          </div>
          <p class="muted small">All connected browsers/phones receive live barcode scans simultaneously, even in <strong>Monitor (Read-Only)</strong> mode.</p>
          <div class="card" style="background:var(--surface-alt);margin:10px 0 0;padding:12px;">
            <div class="small muted">Latest Barcode</div>
            <div style="font-size:20px;font-weight:700;font-family:monospace;margin-top:4px;word-break:break-all;">
              ${state.scans[0] ? esc(state.scans[0].data) : '<span class="muted">No scans yet</span>'}
            </div>
          </div>
        </div>
      </div>
    `;
  }

  function bindOverview() {
    $("btn-ov-broker").onclick = openConnectModal;
    $("btn-query-voi").onclick = async () => {
      toast(`Querying VOI on Port ${state.port}...`, "info");
      const res = await mqttClient.queryDeviceInfo(state.port);
      toast(res.ok ? "VOI device info updated" : (res.error || "QRYSYS failed"), res.ok ? "ok" : "err");
      renderPage();
    };
    $("btn-broker-toggle").onclick = () => {
      if (state.status?.brokerConnected) {
        requestDisconnect();
      } else if (mqttClient.config && mqttClient.config.host) {
        toast(`Connecting to wss://${mqttClient.config.host}:${mqttClient.config.port}${mqttClient.config.path}...`, "info");
        mqttClient.connect(mqttClient.config);
      } else {
        openConnectModal();
      }
    };
    $("btn-soft-trigger").onclick = () => sendCmd("SCNTRG1");
  }

  function getDirtyPorts() {
    const dp = state.status?.dirtyPorts || {};
    return Object.entries(dp)
      .filter(([, isDirty]) => !!isDirty)
      .map(([p]) => parseInt(p, 10))
      .filter((p) => !Number.isNaN(p));
  }

  function performDisconnect() {
    mqttClient.disconnect(true);
    toast("Disconnected from MQTT broker", "info");
  }

  function requestDisconnect() {
    const dirtyPorts = getDirtyPorts();
    if (dirtyPorts.length > 0 && isController()) {
      const portLabel = dirtyPorts.map((p) => `Port ${p}`).join(", ");
      $("unsaved-modal-msg").innerHTML =
        `You have unsaved temporary (<code>#</code>) changes on <strong>${esc(portLabel)}</strong>. Would you like to save them to non-volatile memory before disconnecting?`;
      $("unsaved-modal").classList.remove("hidden");
      return;
    }
    performDisconnect();
  }

  // 2. READ RESULTS
  function renderResults() {
    const rows = state.scans.map((s) => `
      <tr>
        <td>${esc(s.date)}</td>
        <td>${esc(s.time)}</td>
        <td><span class="pill pill-info">Port ${s.port}</span></td>
        <td><code>${esc(s.data)}</code></td>
      </tr>
    `).join("");

    return `
      <div class="page-header">
        <div>
          <h1>Read Results</h1>
          <p>Live barcode scan stream (works in both Controller and Monitor Read-Only modes)</p>
        </div>
        <div class="page-actions">
          <button class="btn btn-primary controller-only" id="res-trig-scn" ${roAttr()}>SCNTRG1</button>
          <button class="btn btn-secondary" id="res-clear">Clear</button>
        </div>
      </div>
      <div class="card">
        <div class="table-wrap">
          <table>
            <thead><tr><th>Date</th><th>Time</th><th>Port</th><th>Result</th></tr></thead>
            <tbody>${rows || '<tr><td colspan="4" class="muted">Waiting for barcode scans...</td></tr>'}</tbody>
          </table>
        </div>
      </div>
    `;
  }

  function bindResults() {
    $("res-trig-scn").onclick = () => sendCmd("SCNTRG1");
    $("res-clear").onclick = () => {
      state.scans = [];
      $("nav-scan-count").textContent = "0";
      renderPage();
    };
  }

  // 3. CODE SYMBOLOGIES
  function renderSymbologies() {
    const list = window.VOI_PARAMS.symbologies[state.symTab] || [];
    const dis = roAttr();
    const cards = list.map((s) => {
      const enabled = getVal(s.id, s.ena, s.defEna) === "1";
      let extras = "";
      if (enabled && (s.min || s.max || s.flags || s.selects)) {
        let items = "";
        if (s.min) items += `<div class="field"><label>Min Len</label><input type="number" class="sym-attr" data-pid="${s.id}" data-attr="${s.min[0]}" min="${s.min[2]}" max="${s.min[3]}" value="${esc(getVal(s.id, s.min[0], s.min[1]))}" ${dis} /></div>`;
        if (s.max) items += `<div class="field"><label>Max Len</label><input type="number" class="sym-attr" data-pid="${s.id}" data-attr="${s.max[0]}" min="${s.max[2]}" max="${s.max[3]}" value="${esc(getVal(s.id, s.max[0], s.max[1]))}" ${dis} /></div>`;
        (s.selects || []).forEach((sel) => {
          const cur = getVal(s.id, sel.attr, sel.def);
          const opts = sel.options.map(([v, l]) => `<option value="${v}" ${cur === v ? "selected" : ""}>${l}</option>`).join("");
          items += `<div class="field"><label>${sel.label}</label><select class="sym-attr" data-pid="${s.id}" data-attr="${sel.attr}" ${dis}>${opts}</select></div>`;
        });
        (s.flags || []).forEach((fl) => {
          const chk = getVal(s.id, fl.attr, fl.def) === "1";
          items += `<div class="field" style="grid-column:span 2"><div class="switch-row"><span>${fl.label}</span><label class="switch"><input type="checkbox" class="sym-flag" data-pid="${s.id}" data-attr="${fl.attr}" ${chk ? "checked" : ""} ${dis} /><span class="slider"></span></label></div></div>`;
        });
        extras = `<div class="sym-extras">${items}</div>`;
      }
      return `
        <div class="sym-card ${enabled ? "enabled" : ""}">
          <div class="sym-header">
            <div><div class="sym-name">${esc(s.name)}</div><div class="sym-id">${s.id}</div></div>
            <label class="switch"><input type="checkbox" class="sym-ena" data-pid="${s.id}" data-attr="${s.ena}" ${enabled ? "checked" : ""} ${dis} /><span class="slider"></span></label>
          </div>
          ${extras}
        </div>
      `;
    }).join("");

    return `
      <div class="page-header">
        <div><h1>Code Symbologies</h1><p>1D, 2D, Postal, and OCR symbologies (temporary <code>#</code> commands)</p></div>
        <div class="page-actions"><button class="btn btn-secondary controller-only" id="btn-sync-sym" ${dis}>Sync Tab from Device</button></div>
      </div>
      <div class="tabs">
        <button class="tab-btn ${state.symTab === "1d" ? "active" : ""}" data-tab="1d">1D Codes (24)</button>
        <button class="tab-btn ${state.symTab === "2d" ? "active" : ""}" data-tab="2d">2D Codes (10)</button>
        <button class="tab-btn ${state.symTab === "postal" ? "active" : ""}" data-tab="postal">Postal (7)</button>
        <button class="tab-btn ${state.symTab === "ocr" ? "active" : ""}" data-tab="ocr">OCR (3)</button>
      </div>
      <div class="sym-grid">${cards}</div>
    `;
  }

  function serializeSym(pid) {
    const all = Object.values(window.VOI_PARAMS.symbologies).flat();
    const s = all.find((x) => x.id === pid);
    if (!s) return "";
    const parts = [`${s.ena}${getVal(pid, s.ena, s.defEna)}`];
    if (s.min) parts.push(`${s.min[0]}${getVal(pid, s.min[0], s.min[1])}`);
    if (s.max) parts.push(`${s.max[0]}${getVal(pid, s.max[0], s.max[1])}`);
    (s.selects || []).forEach((sel) => parts.push(`${sel.attr}${getVal(pid, sel.attr, sel.def)}`));
    (s.flags || []).forEach((fl) => parts.push(`${fl.attr}${getVal(pid, fl.attr, fl.def)}`));
    return `${pid}${parts.join(",")}`;
  }

  function bindSymbologies() {
    document.querySelectorAll(".tab-btn").forEach((b) => { b.onclick = () => { state.symTab = b.dataset.tab; renderPage(); }; });
    $("btn-sync-sym").onclick = () => syncGroup(state.symTab);
    document.querySelectorAll(".sym-ena").forEach((el) => {
      el.onchange = async () => { setValLocal(el.dataset.pid, el.dataset.attr, el.checked ? "1" : "0"); renderPage(); await sendCmd(serializeSym(el.dataset.pid)); };
    });
    document.querySelectorAll(".sym-flag").forEach((el) => {
      el.onchange = async () => { setValLocal(el.dataset.pid, el.dataset.attr, el.checked ? "1" : "0"); await sendCmd(serializeSym(el.dataset.pid)); };
    });
    document.querySelectorAll(".sym-attr").forEach((el) => {
      el.onchange = async () => { setValLocal(el.dataset.pid, el.dataset.attr, el.value); await sendCmd(serializeSym(el.dataset.pid)); };
    });
  }

  // 4. TRIGGER MODE
  function renderTrigger() {
    const dis = roAttr();
    const mode = getVal("SCN", "MOD", "2");
    const tce = getVal("SCN", "TCE", "0") === "1";
    const ort = parseInt(getVal("ORT", "SET", "3000"), 10) || 0;
    const senIst = parseInt(getVal("SEN", "IST", "200"), 10) || 0;
    const senTrg = getVal("SEN", "TRG", "2");
    const senLvl = getVal("SEN", "LVL", "2");
    const senIrl = getVal("SEN", "IRL", "2");
    const rrdEna = getVal("RRD", "ENA", "0") === "1";
    const rrdDur = getVal("RRD", "DUR", "1500");
    const rrdRen = getVal("RRD", "REN", "0") === "1";
    const modes = [["0","Level"],["2","Sense"],["3","Continuous"],["4","Pulse"],["7","Multi-Session"]];

    return `
      <div class="page-header">
        <div><h1>Trigger Mode</h1><p>Scan mode, serial trigger commands, timeouts, and sensitivity</p></div>
        <div class="page-actions">
          <button class="btn btn-secondary controller-only" id="btn-sync-trigger" ${dis}>Sync from Device</button>
          <button class="btn btn-primary controller-only" id="btn-trig-now" ${dis}>Trigger Scan (SCNTRG1)</button>
        </div>
      </div>
      <div class="card">
        <div class="card-title">Scan Mode (<code>SCNMOD</code>)</div>
        <div class="seg-group">${modes.map(([v, l]) => `<button class="seg-btn ${mode === v ? "active" : ""}" data-scnmod="${v}" ${dis}>${l}</button>`).join("")}</div>
        <div class="switch-row" style="margin-top:14px;">
          <div><strong>Enable Serial Trigger Commands (<code>SCNTCE</code>)</strong><div class="small muted">Allows remote ASCII start/stop commands (e.g., <code>*T</code> / <code>*P</code>)</div></div>
          <label class="switch"><input type="checkbox" id="trg-tce" ${tce ? "checked" : ""} ${dis} /><span class="slider"></span></label>
        </div>
        <div style="margin-top:10px;"><button class="btn btn-secondary btn-sm controller-only" id="btn-preset-star-tp" ${dis}>Apply *T / *P Preset (Level + SCNTCE1 + *T/*P)</button></div>
      </div>
      <div class="grid-2">
        <div class="card">
          <div class="card-title">Decode Session Timeout (<code>ORTSET</code>)</div>
          <div class="field"><label>Timeout in ms (0 = disabled)</label><input type="number" id="trg-ort" min="0" max="3600000" value="${ort}" ${dis} /></div>
        </div>
        <div class="card">
          <div class="card-title">Reread Timeout (<code>RRD</code>)</div>
          <div class="switch-row"><span>Enable Reread Timeout</span><label class="switch"><input type="checkbox" id="trg-rrd-ena" ${rrdEna ? "checked" : ""} ${dis} /><span class="slider"></span></label></div>
          <div class="grid-2" style="margin-top:8px;">
            <div class="field"><label>Duration (ms)</label><input type="number" id="trg-rrd-dur" min="1" max="3600000" value="${esc(rrdDur)}" ${(!rrdEna || dis) ? "disabled" : ""} /></div>
            <div class="switch-row" style="align-self:end;"><span>No Double Reading</span><label class="switch"><input type="checkbox" id="trg-rrd-ren" ${rrdRen ? "checked" : ""} ${(!rrdEna || dis) ? "disabled" : ""} /><span class="slider"></span></label></div>
          </div>
        </div>
      </div>
      <div class="card">
        <div class="card-title">Sense Mode Sensitivity (<code>SEN</code>)</div>
        <div class="grid-4">
          <div class="field"><label>Image Stabilization (ms)</label><input type="number" id="trg-sen-ist" min="0" max="3000" value="${senIst}" ${dis} /></div>
          <div class="field"><label>Trigger Source</label><select id="trg-sen-trg" ${dis}><option value="0" ${senTrg==="0"?"selected":""}>Image Change</option><option value="1" ${senTrg==="1"?"selected":""}>IR Proximity</option><option value="2" ${senTrg==="2"?"selected":""}>Both</option></select></div>
          <div class="field"><label>Image Sensitivity (1-20)</label><input type="number" id="trg-sen-lvl" min="1" max="20" value="${esc(senLvl)}" ${dis} /></div>
          <div class="field"><label>IR Sensitivity (1-10)</label><input type="number" id="trg-sen-irl" min="1" max="10" value="${esc(senIrl)}" ${dis} /></div>
        </div>
      </div>
    `;
  }

  function bindTrigger() {
    $("btn-sync-trigger").onclick = () => syncGroup("trigger");
    $("btn-trig-now").onclick = () => sendCmd("SCNTRG1");
    document.querySelectorAll("[data-scnmod]").forEach((b) => {
      b.onclick = async () => { setValLocal("SCN", "MOD", b.dataset.scnmod); renderPage(); await sendCmd(`SCNMOD${b.dataset.scnmod}`); };
    });
    $("trg-tce").onchange = (e) => { const v = e.target.checked ? "1" : "0"; setValLocal("SCN", "TCE", v); sendCmd(`SCNTCE${v}`); };
    $("btn-preset-star-tp").onclick = async () => {
      await sendCmd("SCNMOD0"); await sendCmd("SCNTCE1"); await sendCmd("SCNTCT2A54"); await sendCmd("SCNTCP2A50");
      setValLocal("SCN", "MOD", "0"); setValLocal("SCN", "TCE", "1"); renderPage();
    };
    $("trg-ort").onchange = (e) => { setValLocal("ORT", "SET", e.target.value); sendCmd(`ORTSET${e.target.value}`); };
    const sendRrd = () => {
      const ena = $("trg-rrd-ena").checked ? "1" : "0";
      const dur = $("trg-rrd-dur").value || "1500";
      const ren = $("trg-rrd-ren").checked ? "1" : "0";
      setValLocal("RRD", "ENA", ena); setValLocal("RRD", "DUR", dur); setValLocal("RRD", "REN", ren);
      sendCmd(`RRDENA${ena},DUR${dur},REN${ren}`); renderPage();
    };
    $("trg-rrd-ena").onchange = sendRrd; $("trg-rrd-dur").onchange = sendRrd; $("trg-rrd-ren").onchange = sendRrd;
    const sendSen = () => {
      const ist = $("trg-sen-ist").value || "200"; const trg = $("trg-sen-trg").value;
      const lvl = $("trg-sen-lvl").value || "2"; const irl = $("trg-sen-irl").value || "2";
      setValLocal("SEN", "IST", ist); setValLocal("SEN", "TRG", trg); setValLocal("SEN", "LVL", lvl); setValLocal("SEN", "IRL", irl);
      sendCmd(`SENIST${ist},TRG${trg},LVL${lvl},IRL${irl}`);
    };
    ["trg-sen-ist", "trg-sen-trg", "trg-sen-lvl", "trg-sen-irl"].forEach((id) => { $(id).onchange = sendSen; });
  }

  // 5. READING PERFORMANCE
  function renderPerformance() {
    const dis = roAttr();
    const saf = getVal("SAF", "LVL", "0");
    const een = getVal("EXP", "EEN", "1") === "1";
    const emn = getVal("EXP", "EMN", "20");
    const emx = getVal("EXP", "EMX", "300");
    const gen = getVal("EXP", "GEN", "0") === "1";
    const gmn = getVal("EXP", "GMN", "1");
    const gmx = getVal("EXP", "GMX", "33");
    const lvl = getVal("EXP", "LVL", "0");

    return `
      <div class="page-header">
        <div><h1>Reading Performance</h1><p>Security level, exposure & gain limits, and scanning preference</p></div>
        <div class="page-actions"><button class="btn btn-secondary controller-only" id="btn-sync-perf" ${dis}>Sync from Device</button></div>
      </div>
      <div class="card">
        <div class="card-title">Security Level (<code>SAFLVL</code>)</div>
        <div class="seg-group">${["0","1","2","3"].map((v) => `<button class="seg-btn ${saf===v?"active":""}" data-saf="${v}" ${dis}>Level ${parseInt(v,10)+1}</button>`).join("")}</div>
      </div>
      <div class="card">
        <div class="card-title">Exposure & Gain Limits (<code>EXP</code>)</div>
        <div class="grid-3">
          <div class="switch-row"><span>Exposure Limit</span><label class="switch"><input type="checkbox" id="exp-een" ${een?"checked":""} ${dis} /><span class="slider"></span></label></div>
          <div class="field"><label>Exposure Min</label><input type="number" id="exp-emn" value="${esc(emn)}" ${(!een||dis)?"disabled":""} /></div>
          <div class="field"><label>Exposure Max</label><input type="number" id="exp-emx" value="${esc(emx)}" ${(!een||dis)?"disabled":""} /></div>
          <div class="switch-row"><span>Gain Limit</span><label class="switch"><input type="checkbox" id="exp-gen" ${gen?"checked":""} ${dis} /><span class="slider"></span></label></div>
          <div class="field"><label>Gain Min</label><input type="number" id="exp-gmn" value="${esc(gmn)}" ${(!gen||dis)?"disabled":""} /></div>
          <div class="field"><label>Gain Max</label><input type="number" id="exp-gmx" value="${esc(gmx)}" ${(!gen||dis)?"disabled":""} /></div>
        </div>
      </div>
      <div class="card">
        <div class="card-title">Scanning Preference (<code>EXPLVL</code>)</div>
        <div class="seg-group">
          <button class="seg-btn ${lvl==="0"?"active":""}" data-explvl="0" ${dis}>Normal Mode</button>
          <button class="seg-btn ${lvl==="2"?"active":""}" data-explvl="2" ${dis}>Screen Mode</button>
        </div>
      </div>
    `;
  }

  function bindPerformance() {
    $("btn-sync-perf").onclick = () => syncGroup("performance");
    document.querySelectorAll("[data-saf]").forEach((b) => { b.onclick = () => { setValLocal("SAF", "LVL", b.dataset.saf); renderPage(); sendCmd(`SAFLVL${b.dataset.saf}`); }; });
    const sendExp = () => {
      const een = $("exp-een").checked ? "1" : "0"; const emn = $("exp-emn").value || "20"; const emx = $("exp-emx").value || "300";
      const gen = $("exp-gen").checked ? "1" : "0"; const gmn = $("exp-gmn").value || "1"; const gmx = $("exp-gmx").value || "33";
      const lvl = getVal("EXP", "LVL", "0");
      setValLocal("EXP", "EEN", een); setValLocal("EXP", "EMN", emn); setValLocal("EXP", "EMX", emx);
      setValLocal("EXP", "GEN", gen); setValLocal("EXP", "GMN", gmn); setValLocal("EXP", "GMX", gmx);
      sendCmd(`EXPEEN${een},EMN${emn},EMX${emx},GEN${gen},GMN${gmn},GMX${gmx},LVL${lvl}`); renderPage();
    };
    ["exp-een", "exp-emn", "exp-emx", "exp-gen", "exp-gmn", "exp-gmx"].forEach((id) => { $(id).onchange = sendExp; });
    document.querySelectorAll("[data-explvl]").forEach((b) => { b.onclick = () => { setValLocal("EXP", "LVL", b.dataset.explvl); sendExp(); }; });
  }

  // 6. ROI
  function renderRoi() {
    const dis = roAttr();
    const ena = getVal("CAD", "ENA", "0") === "1";
    const top = parseInt(getVal("CAD", "TOP", "0"), 10) || 0;
    const bot = parseInt(getVal("CAD", "BOT", "100"), 10) || 100;
    const lef = parseInt(getVal("CAD", "LEF", "0"), 10) || 0;
    const rig = parseInt(getVal("CAD", "RIG", "100"), 10) || 100;
    return `
      <div class="page-header">
        <div><h1>Region of Interest (ROI)</h1><p>Restrict decoding to a percentage window (<code>CAD</code>)</p></div>
        <div class="page-actions"><button class="btn btn-secondary controller-only" id="btn-sync-roi" ${dis}>Sync from Device</button></div>
      </div>
      <div class="grid-2">
        <div class="card">
          <div class="switch-row"><strong>Enable ROI Decoding</strong><label class="switch"><input type="checkbox" id="roi-ena" ${ena?"checked":""} ${dis} /><span class="slider"></span></label></div>
          <div class="grid-2" style="margin-top:12px;">
            <div class="field"><label>Top (%)</label><input type="number" id="roi-top" min="0" max="99" value="${top}" ${(!ena||dis)?"disabled":""} /></div>
            <div class="field"><label>Bottom (%)</label><input type="number" id="roi-bot" min="1" max="100" value="${bot}" ${(!ena||dis)?"disabled":""} /></div>
            <div class="field"><label>Left (%)</label><input type="number" id="roi-lef" min="0" max="99" value="${lef}" ${(!ena||dis)?"disabled":""} /></div>
            <div class="field"><label>Right (%)</label><input type="number" id="roi-rig" min="1" max="100" value="${rig}" ${(!ena||dis)?"disabled":""} /></div>
          </div>
        </div>
        <div class="card">
          <div class="card-title">ROI Preview</div>
          <div class="roi-stage"><div class="roi-box" style="left:${lef}%;top:${top}%;width:${Math.max(0,rig-lef)}%;height:${Math.max(0,bot-top)}%;opacity:${ena?1:0.3};"></div></div>
        </div>
      </div>
    `;
  }

  function bindRoi() {
    $("btn-sync-roi").onclick = () => syncGroup("roi");
    const sendRoi = () => {
      const ena = $("roi-ena").checked ? "1" : "0";
      const top = Math.max(0, Math.min(99, parseInt($("roi-top").value, 10) || 0));
      const bot = Math.max(top + 1, Math.min(100, parseInt($("roi-bot").value, 10) || 100));
      const lef = Math.max(0, Math.min(99, parseInt($("roi-lef").value, 10) || 0));
      const rig = Math.max(lef + 1, Math.min(100, parseInt($("roi-rig").value, 10) || 100));
      setValLocal("CAD", "ENA", ena); setValLocal("CAD", "TOP", top); setValLocal("CAD", "BOT", bot);
      setValLocal("CAD", "LEF", lef); setValLocal("CAD", "RIG", rig);
      sendCmd(`CADENA${ena},TOP${top},BOT${bot},LEF${lef},RIG${rig}`); renderPage();
    };
    ["roi-ena", "roi-top", "roi-bot", "roi-lef", "roi-rig"].forEach((id) => { $(id).onchange = sendRoi; });
  }

  // 7. DATA FORMATTING
  function simulateDfm(inputStr, steps) {
    const data = Array.from(inputStr || ""); let ptr = 0; const out = [];
    for (const st of steps) {
      const h1 = parseInt(st.hex1 || "00", 16) || 0;
      const h2 = parseInt(st.hex2 || "00", 16) || 0;
      const n = parseInt(st.num, 10) || 0;
      switch (st.code) {
        case "F1": out.push(...data.slice(ptr)); if (h1) out.push(String.fromCharCode(h1)); ptr = data.length; break;
        case "F2": out.push(...data.slice(ptr, ptr + n)); if (h1) out.push(String.fromCharCode(h1)); ptr = Math.min(data.length, ptr + n); break;
        case "F3": { const i = data.indexOf(String.fromCharCode(h1), ptr); if (i !== -1) { out.push(...data.slice(ptr, i)); if (h2) out.push(String.fromCharCode(h2)); ptr = i; } break; }
        case "F4": for (let i = 0; i < n; i++) out.push(String.fromCharCode(h1)); break;
        case "F5": ptr = Math.min(data.length, ptr + n); break;
        case "F6": ptr = Math.max(0, ptr - n); break;
        case "F7": ptr = 0; break;
        case "EA": ptr = Math.max(0, data.length - 1); break;
        case "F8": { const i = data.indexOf(String.fromCharCode(h1), ptr); if (i !== -1) ptr = i; break; }
        case "E9": { const t = Math.max(0, (data.length - ptr) - n); out.push(...data.slice(ptr, ptr + t)); ptr = data.length; break; }
        case "B0": { const i = data.join("").indexOf(st.str1 || "", ptr); if (i !== -1) ptr = i; break; }
        case "B1": { const i = data.join("").lastIndexOf(st.str1 || "", ptr); if (i !== -1) ptr = i; break; }
        case "BA": { const tail = data.slice(ptr).join(""); const f = st.str1 || ""; const r = st.str2 || ""; if (f) { const rep = n === 0 ? tail.split(f).join(r) : tail.replace(f, r); data.splice(ptr, data.length - ptr, ...Array.from(rep)); } break; }
        case "E4": { const o = String.fromCharCode(h1), nw = String.fromCharCode(h2); for (let i = 0; i < data.length; i++) if (data[i] === o) data[i] = nw; break; }
      }
    }
    return out.map((c) => { const k = c.charCodeAt(0); return (k < 32 || k > 126) ? `%${k.toString(16).toUpperCase().padStart(2, "0")}` : c; }).join("");
  }

  function buildDfmPayload(steps) {
    if (!steps.length) return "";
    let body = "069999999999";
    for (const st of steps) {
      const h1 = (st.hex1 || "00").toUpperCase().padStart(2, "0").slice(-2);
      const h2 = (st.hex2 || "00").toUpperCase().padStart(2, "0").slice(-2);
      const n2 = String(Math.max(0, parseInt(st.num, 10) || 0)).padStart(2, "0");
      body += st.code;
      if (st.code === "F1" || st.code === "F8") body += h1;
      else if (st.code === "F2") body += n2 + h1;
      else if (st.code === "F3") body += h1 + h2;
      else if (st.code === "F4") body += h1 + n2;
      else if (st.code === "F5" || st.code === "F6" || st.code === "E9") body += n2;
      else if (st.code === "B0" || st.code === "B1") { const hx = asciiToHex(st.str1 || ""); body += String(hx.length / 2).padStart(4, "0") + hx; }
      else if (st.code === "BA") { const s1 = asciiToHex(st.str1 || ""), s2 = asciiToHex(st.str2 || ""); body += n2 + String(s1.length / 2).padStart(2, "0") + s1 + String(s2.length / 2).padStart(2, "0") + s2; }
      else if (st.code === "E4") body += "02" + h1 + h2;
    }
    return body;
  }

  function renderFormatting() {
    const dis = roAttr();
    const cprEna = getVal("CPR", "ENA", "0") === "1"; const cprSet = hexToAscii(getVal("CPR", "SET", ""));
    const csuEna = getVal("CSU", "ENA", "0") === "1"; const csuSet = hexToAscii(getVal("CSU", "SET", ""));
    const aidEna = getVal("AID", "ENA", "0") === "1"; const dfmEna = getVal("DFM", "ENA", "0") === "1";
    const cmdOptions = window.VOI_PARAMS.dfmCommands.map((c) => `<option value="${c.code}">${esc(c.label)}</option>`).join("");
    const stepHtml = state.dfmSteps.map((st, idx) => {
      const meta = window.VOI_PARAMS.dfmCommands.find((c) => c.code === st.code);
      const inputs = (meta?.fields || []).map((f) => `<div class="field" style="min-width:110px;flex:1;"><label>${esc(f.label)}</label><input type="${f.k==="num"?"number":"text"}" class="dfm-input" data-idx="${idx}" data-key="${f.k}" value="${esc(st[f.k] ?? f.def)}" /></div>`).join("");
      return `<div class="dfm-step"><div class="dfm-step-header"><strong>#${idx+1} ${esc(meta?.label || st.code)}</strong><div style="display:flex;gap:4px;"><button class="btn btn-secondary btn-sm dfm-up" data-idx="${idx}">&#8593;</button><button class="btn btn-secondary btn-sm dfm-dn" data-idx="${idx}">&#8595;</button><button class="btn btn-secondary btn-sm dfm-rm" data-idx="${idx}">&times;</button></div></div>${inputs ? `<div class="dfm-controls">${inputs}</div>` : ""}</div>`;
    }).join("");

    return `
      <div class="page-header">
        <div><h1>Data Formatting</h1><p>Prefix, Suffix, AIM ID, and Data Format Sequence Builder</p></div>
        <div class="page-actions">
          <button class="btn btn-secondary" id="btn-ascii-ref">ASCII Table</button>
          <button class="btn btn-secondary controller-only" id="btn-sync-fmt" ${dis}>Sync from Device</button>
        </div>
      </div>
      <div class="grid-2">
        <div class="card">
          <div class="card-title">Custom Prefix (<code>CPR</code>)</div>
          <div class="switch-row"><span>Enable Prefix</span><label class="switch"><input type="checkbox" id="cpr-ena" ${cprEna?"checked":""} ${dis} /><span class="slider"></span></label></div>
          <div class="field"><label>Prefix (ASCII or %XX hex)</label><input type="text" id="cpr-set" value="${esc(cprSet)}" placeholder="e.g. %02" ${dis} /></div>
        </div>
        <div class="card">
          <div class="card-title">Custom Suffix (<code>CSU</code>) & AIM ID (<code>AID</code>)</div>
          <div class="switch-row"><span>Enable Suffix</span><label class="switch"><input type="checkbox" id="csu-ena" ${csuEna?"checked":""} ${dis} /><span class="slider"></span></label></div>
          <div class="field"><label>Suffix (ASCII or %XX hex)</label><input type="text" id="csu-set" value="${esc(csuSet)}" placeholder="e.g. %0D%0A" ${dis} /></div>
          <div class="switch-row" style="margin-top:8px;"><span>Transmit AIM ID (<code>AIDENA</code>)</span><label class="switch"><input type="checkbox" id="aid-ena" ${aidEna?"checked":""} ${dis} /><span class="slider"></span></label></div>
        </div>
      </div>
      <div class="card">
        <div class="card-title"><span>Data Format Sequence (<code>DFM</code>)</span><label class="switch"><input type="checkbox" id="dfm-ena" ${dfmEna?"checked":""} ${dis} /><span class="slider"></span></label></div>
        <div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px;">
          <select id="dfm-add-select" style="flex:1;min-width:220px;">${cmdOptions}</select>
          <button class="btn btn-secondary" id="dfm-add-btn">+ Add Step</button>
          <button class="btn btn-primary controller-only" id="dfm-send-btn" ${dis}>Send Sequence</button>
          <button class="btn btn-secondary controller-only" id="dfm-clear-btn" ${dis}>Clear on Device</button>
        </div>
        ${stepHtml || '<p class="muted small">No formatting steps added yet.</p>'}
        <div class="grid-2" style="margin-top:12px;padding-top:12px;border-top:1px solid var(--border);">
          <div class="field"><label>Simulator Test Input</label><input type="text" id="dfm-test-in" value="${esc(state.dfmTestInput)}" /></div>
          <div class="field"><label>Simulated Output</label><input type="text" id="dfm-test-out" value="${esc(simulateDfm(state.dfmTestInput, state.dfmSteps))}" readonly /></div>
        </div>
      </div>
    `;
  }

  function bindFormatting() {
    $("btn-ascii-ref").onclick = () => $("ascii-modal").classList.remove("hidden");
    $("btn-sync-fmt").onclick = () => syncGroup("formatting");
    const sendCpr = () => { const e = $("cpr-ena").checked ? "1" : "0"; const h = asciiToHex($("cpr-set").value); setValLocal("CPR", "ENA", e); setValLocal("CPR", "SET", h); sendCmd(`CPRENA${e},SET${h}`); };
    $("cpr-ena").onchange = sendCpr; $("cpr-set").onchange = sendCpr;
    const sendCsu = () => { const e = $("csu-ena").checked ? "1" : "0"; const h = asciiToHex($("csu-set").value); setValLocal("CSU", "ENA", e); setValLocal("CSU", "SET", h); sendCmd(`CSUENA${e},SET${h}`); };
    $("csu-ena").onchange = sendCsu; $("csu-set").onchange = sendCsu;
    $("aid-ena").onchange = (e) => { const v = e.target.checked ? "1" : "0"; setValLocal("AID", "ENA", v); sendCmd(`AIDENA${v}`); };
    $("dfm-ena").onchange = (e) => { const v = e.target.checked ? "1" : "0"; setValLocal("DFM", "ENA", v); sendCmd(`DFMENA${v}`); };
    $("dfm-add-btn").onclick = () => {
      const code = $("dfm-add-select").value;
      const meta = window.VOI_PARAMS.dfmCommands.find((c) => c.code === code);
      const step = { code }; (meta?.fields || []).forEach((f) => { step[f.k] = f.def; });
      state.dfmSteps.push(step); renderPage();
    };
    document.querySelectorAll(".dfm-input").forEach((el) => { el.oninput = () => { state.dfmSteps[parseInt(el.dataset.idx, 10)][el.dataset.key] = el.value; $("dfm-test-out").value = simulateDfm(state.dfmTestInput, state.dfmSteps); }; });
    document.querySelectorAll(".dfm-rm").forEach((b) => { b.onclick = () => { state.dfmSteps.splice(parseInt(b.dataset.idx, 10), 1); renderPage(); }; });
    document.querySelectorAll(".dfm-up").forEach((b) => { b.onclick = () => { const i = parseInt(b.dataset.idx, 10); if (i > 0) { [state.dfmSteps[i - 1], state.dfmSteps[i]] = [state.dfmSteps[i], state.dfmSteps[i - 1]]; renderPage(); } }; });
    document.querySelectorAll(".dfm-dn").forEach((b) => { b.onclick = () => { const i = parseInt(b.dataset.idx, 10); if (i < state.dfmSteps.length - 1) { [state.dfmSteps[i + 1], state.dfmSteps[i]] = [state.dfmSteps[i], state.dfmSteps[i + 1]]; renderPage(); } }; });
    $("dfm-test-in").oninput = (e) => { state.dfmTestInput = e.target.value; $("dfm-test-out").value = simulateDfm(state.dfmTestInput, state.dfmSteps); };
    $("dfm-send-btn").onclick = async () => {
      const payload = buildDfmPayload(state.dfmSteps);
      if (!payload) return toast("Add at least one formatting step first", "err");
      await sendCmd("DFMCLR0"); await sendCmd(`DFMADD${payload}`); await sendCmd("DFMENA1,USE0");
      setValLocal("DFM", "ENA", "1"); renderPage();
    };
    $("dfm-clear-btn").onclick = async () => {
      state.dfmSteps = []; await sendCmd("DFMCLR0"); await sendCmd("DFMENA0"); setValLocal("DFM", "ENA", "0"); renderPage();
    };
  }

  // 8. MATCH CODE
  function renderMatchCode() {
    const dis = roAttr();
    const catchOn = getVal("NR1", "SMB", "0") === "1";
    const mcs = hexToAscii(getVal("NRE", "MCS", "")); const mct = getVal("NRE", "MCT", "0");
    const gss = hexToAscii(getVal("NRE", "GSS", "")); const bss = hexToAscii(getVal("NRE", "BSS", ""));
    const mss = hexToAscii(getVal("NRE", "MSS", "")); const nss = hexToAscii(getVal("NRE", "NSS", ""));
    const grs = getVal("GRS", "ENA", "1");
    const ngs = getVal("NGS", "ENA", "1") === "1"; const nr3 = getVal("NR3", "MSM", "0") === "1";
    const badMode = (ngs && nr3) ? "2" : (ngs ? "1" : "0");

    return `
      <div class="page-header">
        <div><h1>Match Code</h1><p>Reference barcode comparison and output signals</p></div>
        <div class="page-actions">
          <button class="btn btn-secondary" id="btn-ascii-mc">ASCII Table</button>
          <button class="btn btn-secondary controller-only" id="btn-sync-mc" ${dis}>Sync from Device</button>
        </div>
      </div>
      <div class="card">
        <div class="switch-row"><span>Catch Next Scanned Barcode as Match Code (<code>NR1SMB</code>)</span><label class="switch"><input type="checkbox" id="mc-catch" ${catchOn?"checked":""} ${dis} /><span class="slider"></span></label></div>
        <div class="grid-2" style="margin-top:10px;">
          <div class="field"><label>Reference String (<code>NREMCS</code>)</label><input type="text" id="mc-mcs" value="${esc(mcs)}" ${dis} /></div>
          <div class="field"><label>Comparison Mode (<code>NREMCT</code>)</label><div class="seg-group">${[["0","Prefix"],["2","Content"],["1","Suffix"],["3","Equals"]].map(([v,l]) => `<button class="seg-btn ${mct===v?"active":""}" data-mct="${v}" ${dis}>${l}</button>`).join("")}</div></div>
        </div>
      </div>
      <div class="grid-2">
        <div class="card">
          <div class="card-title">Output Signal Activation</div>
          <div class="field" style="margin-bottom:12px;"><label>Good Signal (<code>GRSENA</code>)</label><div class="seg-group"><button class="seg-btn ${grs==="0"?"active":""}" data-grs="0" ${dis}>Off</button><button class="seg-btn ${grs==="1"?"active":""}" data-grs="1" ${dis}>On</button></div></div>
          <div class="field"><label>Bad / Match-NoMatch Signal</label><div class="seg-group"><button class="seg-btn ${badMode==="0"?"active":""}" data-bmode="0" ${dis}>Off</button><button class="seg-btn ${badMode==="1"?"active":""}" data-bmode="1" ${dis}>Bad</button><button class="seg-btn ${badMode==="2"?"active":""}" data-bmode="2" ${dis}>Match / No-Match</button></div></div>
        </div>
        <div class="card">
          <div class="card-title">Output Strings (<code>NRE</code>)</div>
          <div class="grid-2">
            <div class="field"><label>Good (GSS)</label><input type="text" id="mc-gss" value="${esc(gss)}" ${dis} /></div>
            <div class="field"><label>Bad (BSS)</label><input type="text" id="mc-bss" value="${esc(bss)}" ${dis} /></div>
            <div class="field"><label>Match (MSS)</label><input type="text" id="mc-mss" value="${esc(mss)}" ${dis} /></div>
            <div class="field"><label>No-Match (NSS)</label><input type="text" id="mc-nss" value="${esc(nss)}" ${dis} /></div>
          </div>
        </div>
      </div>
    `;
  }

  function bindMatchCode() {
    $("btn-ascii-mc").onclick = () => $("ascii-modal").classList.remove("hidden");
    $("btn-sync-mc").onclick = () => syncGroup("matchcode");
    $("mc-catch").onchange = (e) => { const v = e.target.checked ? "1" : "0"; setValLocal("NR1", "SMB", v); sendCmd(`NR1SMB${v}`); };
    const sendNre = () => {
      const mcs = asciiToHex($("mc-mcs").value), mct = getVal("NRE", "MCT", "0");
      const gss = asciiToHex($("mc-gss").value), bss = asciiToHex($("mc-bss").value);
      const mss = asciiToHex($("mc-mss").value), nss = asciiToHex($("mc-nss").value);
      setValLocal("NRE", "MCS", mcs); setValLocal("NRE", "GSS", gss); setValLocal("NRE", "BSS", bss); setValLocal("NRE", "MSS", mss); setValLocal("NRE", "NSS", nss);
      sendCmd(`NREMCS${mcs},MCT${mct},MSE1,GSS${gss},BSS${bss},MSS${mss},NSS${nss}`);
    };
    ["mc-mcs", "mc-gss", "mc-bss", "mc-mss", "mc-nss"].forEach((id) => { $(id).onchange = sendNre; });
    document.querySelectorAll("[data-mct]").forEach((b) => { b.onclick = () => { setValLocal("NRE", "MCT", b.dataset.mct); renderPage(); sendNre(); }; });
    document.querySelectorAll("[data-grs]").forEach((b) => { b.onclick = () => { setValLocal("GRS", "ENA", b.dataset.grs); renderPage(); sendCmd(`GRSENA${b.dataset.grs}`); }; });
    document.querySelectorAll("[data-bmode]").forEach((b) => {
      b.onclick = async () => {
        const m = b.dataset.bmode, msm = m === "2" ? "1" : "0", ngs = m !== "0" ? "1" : "0";
        setValLocal("NR3", "MSM", msm); setValLocal("NGS", "ENA", ngs); renderPage();
        await sendCmd(`NR3MSM${msm}`); await sendCmd(`NGSENA${ngs}`);
      };
    });
  }

  // 9. SYSTEM SETTINGS
  function renderSystem() {
    const dis = roAttr();
    const grsApl = getVal("GRS", "APL", "1"), grsDur = getVal("GRS", "DUR", "300");
    const ngsApl = getVal("NGS", "APL", "1"), ngsDur = getVal("NGS", "DUR", "300");
    const trgBtn = getVal("TRG", "ENA", "0") === "1", drtSet = getVal("DRT", "SET", "0"), trgSgn = getVal("TRG", "SGN", "2");
    const ill = getVal("ILL", "SCN", "1") === "1", aml = getVal("AML", "ENA", "1") === "1";
    const pwb = getVal("PWB", "ENA", "1") === "1", grb = getVal("GRB", "ENA", "1") === "1";

    return `
      <div class="page-header">
        <div><h1>System Settings</h1><p>Output signals, hardware trigger, illumination, aiming LED, and beeper</p></div>
        <div class="page-actions"><button class="btn btn-secondary controller-only" id="btn-sync-sys" ${dis}>Sync from Device</button></div>
      </div>
      <div class="card">
        <div class="card-title"><span>RS-232 Communication Settings</span><span class="pill pill-warn">Locked in MQTT Mode</span></div>
        <div class="alert alert-info" style="margin-bottom:0;">RS-232 baud/parity settings are locked so remote users cannot break the <strong>115200 8N1</strong> link with <code>ICDM-RX/TCP</code>.</div>
      </div>
      <div class="grid-2">
        <div class="card">
          <div class="card-title">Good Output Signal (<code>GRS</code>)</div>
          <div class="grid-2">
            <div class="field"><label>Polarity</label><select id="sys-grs-apl" ${dis}><option value="0" ${grsApl==="0"?"selected":""}>Low Active</option><option value="1" ${grsApl==="1"?"selected":""}>High Active</option></select></div>
            <div class="field"><label>Pulse (ms)</label><input type="number" id="sys-grs-dur" min="1" max="5000" value="${esc(grsDur)}" ${dis} /></div>
          </div>
        </div>
        <div class="card">
          <div class="card-title">Bad / Match Output Signal (<code>NGS</code>)</div>
          <div class="grid-2">
            <div class="field"><label>Polarity</label><select id="sys-ngs-apl" ${dis}><option value="0" ${ngsApl==="0"?"selected":""}>Low Active</option><option value="1" ${ngsApl==="1"?"selected":""}>High Active</option></select></div>
            <div class="field"><label>Pulse (ms)</label><input type="number" id="sys-ngs-dur" min="1" max="5000" value="${esc(ngsDur)}" ${dis} /></div>
          </div>
        </div>
      </div>
      <div class="card">
        <div class="card-title">Hardware Trigger & Delay</div>
        <div class="grid-3">
          <div class="switch-row"><span>Scan Button (<code>TRGENA</code>)</span><label class="switch"><input type="checkbox" id="sys-trg-btn" ${trgBtn?"checked":""} ${dis} /><span class="slider"></span></label></div>
          <div class="field"><label>Trigger Delay ms (<code>DRTSET</code>)</label><input type="number" id="sys-drt" min="0" max="5000" value="${esc(drtSet)}" ${dis} /></div>
          <div class="field"><label>Trigger Edge (<code>TRGSGN</code>)</label><select id="sys-trg-sgn" ${dis}><option value="1" ${trgSgn==="1"?"selected":""}>Falling Edge</option><option value="2" ${trgSgn==="2"?"selected":""}>Rising Edge</option></select></div>
        </div>
      </div>
      <div class="card">
        <div class="card-title">Illumination & Sound</div>
        <div class="grid-4">
          <div class="switch-row"><span>Illumination</span><label class="switch"><input type="checkbox" id="sys-ill" ${ill?"checked":""} ${dis} /><span class="slider"></span></label></div>
          <div class="switch-row"><span>Aiming LED</span><label class="switch"><input type="checkbox" id="sys-aml" ${aml?"checked":""} ${dis} /><span class="slider"></span></label></div>
          <div class="switch-row"><span>Power-On Beep</span><label class="switch"><input type="checkbox" id="sys-pwb" ${pwb?"checked":""} ${dis} /><span class="slider"></span></label></div>
          <div class="switch-row"><span>Good Read Beep</span><label class="switch"><input type="checkbox" id="sys-grb" ${grb?"checked":""} ${dis} /><span class="slider"></span></label></div>
        </div>
      </div>
    `;
  }

  function bindSystem() {
    $("btn-sync-sys").onclick = () => syncGroup("system");
    const sendGrs = () => { const a = $("sys-grs-apl").value, d = $("sys-grs-dur").value || "300"; setValLocal("GRS", "APL", a); setValLocal("GRS", "DUR", d); sendCmd(`GRSENA${getVal("GRS","ENA","1")},APL${a},DUR${d}`); };
    $("sys-grs-apl").onchange = sendGrs; $("sys-grs-dur").onchange = sendGrs;
    const sendNgs = () => { const a = $("sys-ngs-apl").value, d = $("sys-ngs-dur").value || "300"; setValLocal("NGS", "APL", a); setValLocal("NGS", "DUR", d); sendCmd(`NGSENA${getVal("NGS","ENA","1")},APL${a},DUR${d}`); };
    $("sys-ngs-apl").onchange = sendNgs; $("sys-ngs-dur").onchange = sendNgs;
    $("sys-trg-btn").onchange = (e) => { const v = e.target.checked ? "1" : "0"; setValLocal("TRG", "ENA", v); sendCmd(`TRGENA${v}`); };
    $("sys-drt").onchange = (e) => { setValLocal("DRT", "SET", e.target.value); sendCmd(`DRTSET${e.target.value}`); };
    $("sys-trg-sgn").onchange = (e) => { setValLocal("TRG", "SGN", e.target.value); sendCmd(`TRGSGN${e.target.value}`); };
    $("sys-ill").onchange = (e) => { const v = e.target.checked ? "1" : "0"; setValLocal("ILL", "SCN", v); sendCmd(`ILLSCN${v}`); };
    $("sys-aml").onchange = (e) => { const v = e.target.checked ? "1" : "0"; setValLocal("AML", "ENA", v); sendCmd(`AMLENA${v}`); };
    $("sys-pwb").onchange = (e) => { const v = e.target.checked ? "1" : "0"; setValLocal("PWB", "ENA", v); sendCmd(`PWBENA${v}`); };
    $("sys-grb").onchange = (e) => { const v = e.target.checked ? "1" : "0"; setValLocal("GRB", "ENA", v); sendCmd(`GRBENA${v}`); };
  }

  // 10. DEVICE ACTIONS
  function renderActions() {
    const dis = roAttr();
    const dirty = !!(state.status?.dirtyPorts && state.status.dirtyPorts[state.port]);
    return `
      <div class="page-header"><div><h1>Device Actions</h1><p>Persist temporary RAM (<code>#</code>) edits to non-volatile memory on Port ${state.port}</p></div></div>
      ${dirty ? `<div class="alert alert-warn">Port ${state.port} has unsaved temporary changes in RAM.</div>` : ""}
      <div class="grid-3">
        <div class="card"><div class="card-title">Save Settings on Device</div><p class="muted small">Writes RAM settings permanently (<code>@</code>) and commits custom defaults (<code>@CUSSAV</code>).</p><button class="btn btn-primary btn-full controller-only" id="act-save" ${dis}>Save to Non-Volatile Memory</button></div>
        <div class="card"><div class="card-title">Load Custom Settings</div><p class="muted small">Restores saved custom defaults from NV memory (<code>@CUSDEF</code>).</p><button class="btn btn-secondary btn-full controller-only" id="act-load" ${dis}>Restore Custom Defaults</button></div>
        <div class="card"><div class="card-title">Factory Reset</div><p class="muted small">Resets VOI to factory defaults (<code>#FACDEF</code>).</p><button class="btn btn-danger btn-full controller-only" id="act-factory" ${dis}>Restore Factory Defaults</button></div>
      </div>
    `;
  }

  function bindActions() {
    $("act-save").onclick = doSaveSettings;
    $("act-load").onclick = async () => {
      if (!confirm(`Restore saved custom defaults on Port ${state.port}?`)) return;
      const res = await mqttClient.loadCustomDefaults(state.port);
      toast(res.ok ? "Custom defaults restored" : (res.error || "Restore failed"), res.ok ? "ok" : "err");
    };
    $("act-factory").onclick = async () => {
      if (!confirm(`Restore FACTORY defaults on Port ${state.port}?`)) return;
      const res = await mqttClient.restoreFactoryDefaults(state.port);
      toast(res.ok ? "Factory defaults restored" : (res.error || "Factory reset failed"), res.ok ? "ok" : "err");
    };
  }

  // 11. COMMAND LINE
  function renderCli() {
    const dis = roAttr();
    const logLines = state.logs.map(formatLogLine).join("");
    return `
      <div class="page-header"><div><h1>Command Line & MQTT Traffic</h1><p>Send VOI framed commands or raw ASCII payloads to Port ${state.port}</p></div></div>
      <div class="card">
        <form id="cli-form" style="display:flex;flex-wrap:wrap;gap:8px;">
          <input type="text" id="cli-input" style="flex:1;min-width:200px;font-family:monospace;" placeholder="e.g. QRYSYS, 128*, SCNMOD0" ${dis} />
          <select id="cli-kind" style="width:auto;" ${dis}><option value="framed">VOI Framed (#...;ETX)</option><option value="raw">Raw ASCII (e.g. *T)</option></select>
          <button type="submit" class="btn btn-primary controller-only" ${dis}>Send</button>
        </form>
        <div style="margin-top:10px;display:flex;flex-wrap:wrap;gap:6px;">
          ${["QRYSYS", "128*", "QRC*", "SCN*", "SCNTRG1", "SCNMOD0", "SCNTCE1", "SCNTCT2A54", "SCNTCP2A50"].map((c) => `<button class="btn btn-secondary btn-sm cli-preset" data-cmd="${c}">${c}</button>`).join("")}
        </div>
        <div id="cli-response" class="card" style="margin-top:12px;margin-bottom:0;background:var(--surface-alt);font-family:monospace;font-size:12.5px;white-space:pre-wrap;">Ready.</div>
      </div>
      <div class="card"><div class="card-title">Live MQTT Traffic Log</div><div id="cli-terminal" class="terminal">${logLines || '<div class="muted">No MQTT traffic yet...</div>'}</div></div>
    `;
  }

  function formatLogLine(e) {
    const cls = e.direction === "tx" ? "log-tx" : (e.direction === "err" ? "log-err" : "log-rx");
    return `<div class="log-line ${cls}">[${esc(e.ts)}] ${e.direction.toUpperCase()} P${e.port} (${esc(e.topic)}): ${esc(e.preview)}</div>`;
  }

  function appendCliLog(entry) {
    const term = $("cli-terminal");
    if (!term) return;
    term.insertAdjacentHTML("beforeend", formatLogLine(entry));
    term.scrollTop = term.scrollHeight;
  }

  function bindCli() {
    $("cli-form").onsubmit = async (e) => {
      e.preventDefault();
      const cmd = $("cli-input").value.trim();
      if (!cmd) return;
      $("cli-response").textContent = "Sending...";
      if ($("cli-kind").value === "raw") {
        await triggerRaw(cmd);
        $("cli-response").textContent = `Published raw payload: ${cmd}`;
      } else {
        const res = await sendCmd(cmd, false);
        $("cli-response").textContent = res.ok ? (res.clean || res.body || "ACK") : (res.error || `Status: ${res.status}`);
      }
    };
    document.querySelectorAll(".cli-preset").forEach((b) => { b.onclick = () => { $("cli-input").value = b.dataset.cmd; $("cli-kind").value = "framed"; }; });
    const term = $("cli-terminal"); if (term) term.scrollTop = term.scrollHeight;
  }

  // 12. PRODUCT INFO
  function renderProduct() {
    const dis = roAttr();
    const info = (state.status?.deviceInfoByPort || {})[state.port] || {};
    const rows = Object.entries(info).filter(([k]) => k !== "raw").map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join("");
    return `
      <div class="page-header">
        <div><h1>Product Information</h1><p>VOI reader details from <code>QRYSYS</code> on Port ${state.port}</p></div>
        <div class="page-actions"><button class="btn btn-primary controller-only" id="btn-prod-refresh" ${dis}>Query QRYSYS</button></div>
      </div>
      <div class="card"><div class="table-wrap"><table>${rows || `<tr><td class="muted">${info.raw ? esc(info.raw) : "Click Query QRYSYS (Controller mode) to load device details."}</td></tr>`}</table></div></div>
    `;
  }

  function bindProduct() {
    $("btn-prod-refresh").onclick = async () => {
      const res = await mqttClient.queryDeviceInfo(state.port);
      toast(res.ok ? "Product info loaded" : (res.error || "QRYSYS failed"), res.ok ? "ok" : "err");
      renderPage();
    };
  }

  // ---------------- Connect Modal & Navigation ----------------
  function openConnectModal() {
    const saved = loadSavedConfig();
    $("conn-host").value = saved.host || "";
    $("conn-port").value = saved.port || 8084;
    $("conn-path").value = saved.path || "/mqtt";
    $("conn-user").value = saved.username || "";
    $("conn-pass").value = ""; // never persisted
    $("conn-operator").value = saved.operator || "";
    $("conn-mode").value = saved.mode || "default";
    $("conn-base").value = saved.topicBase || "icdm-tcp";
    $("conn-pub-tpl").value = saved.pubTopicTemplate || "port{port}/rx";
    $("conn-sub-tpl").value = saved.subTopicTemplate || "port{port}/tx";
    $("conn-spb-group").value = saved.spbGroup || "Pepperl-Fuchs";
    $("conn-spb-node").value = saved.spbNode || "DeviceMaster";
    $("conn-timeout").value = saved.timeoutSec || 5;
    $("conn-error").classList.add("hidden");
    $("connect-modal").classList.remove("hidden");
  }

  function closeDrawer() {
    $("sidebar").classList.remove("open");
    $("drawer-backdrop").classList.add("hidden");
  }

  function navigate(page) {
    state.page = page;
    document.querySelectorAll(".nav-item").forEach((b) => b.classList.toggle("active", b.dataset.page === page));
    closeDrawer();
    renderPage();

    const autoMap = { trigger: "trigger", performance: "performance", roi: "roi", formatting: "formatting", matchcode: "matchcode", system: "system" };
    const grp = autoMap[page];
    if (grp && isController() && !state.syncedPages.has(`${state.port}:${grp}`)) {
      syncGroup(grp, true);
    }
  }

  document.addEventListener("DOMContentLoaded", () => {
    $("menu-btn").onclick = () => { $("sidebar").classList.add("open"); $("drawer-backdrop").classList.remove("hidden"); };
    $("close-drawer-btn").onclick = closeDrawer;
    $("drawer-backdrop").onclick = closeDrawer;
    document.querySelectorAll(".nav-item").forEach((b) => { b.onclick = () => navigate(b.dataset.page); });

    $("port-select").onchange = (e) => { state.port = parseInt(e.target.value, 10) || 1; updateChrome(); renderPage(); };
    $("btn-quick-trigger").onclick = () => sendCmd("SCNTRG1");
    $("btn-save-nv").onclick = doSaveSettings;
    $("btn-open-connect").onclick = openConnectModal;
    $("close-connect-modal").onclick = () => $("connect-modal").classList.add("hidden");

    // Lock banner controls
    $("btn-claim-control").onclick = () => mqttClient.claimControl(false);
    $("btn-force-takeover").onclick = () => {
      const who = state.status?.lockHolder?.operator || "the current controller";
      if (confirm(`Force takeover control from ${who}? They will be switched to Read-Only Monitor mode.`)) {
        mqttClient.claimControl(true);
      }
    };
    $("btn-release-control").onclick = () => mqttClient.releaseControl();

    // ASCII table
    $("ascii-table-grid").innerHTML = window.VOI_PARAMS.asciiControl
      .map(([hex, name]) => `<div class="ascii-cell"><span>%${hex}</span><strong>${name}</strong></div>`).join("");
    $("close-ascii-modal").onclick = () => $("ascii-modal").classList.add("hidden");

    // Unsaved settings modal before disconnect
    const closeUnsaved = () => $("unsaved-modal").classList.add("hidden");
    $("close-unsaved-modal").onclick = closeUnsaved;
    $("btn-unsaved-cancel").onclick = closeUnsaved;
    $("btn-unsaved-discard").onclick = () => {
      closeUnsaved();
      performDisconnect();
    };
    $("btn-unsaved-save").onclick = async () => {
      const saveBtn = $("btn-unsaved-save");
      saveBtn.disabled = true;
      saveBtn.textContent = "Saving to Device...";
      try {
        const dirtyPorts = getDirtyPorts();
        let allOk = true;
        for (const p of dirtyPorts) {
          const res = await mqttClient.saveSettingsOnDevice(p);
          if (!res.ok) {
            allOk = false;
            toast(`Failed to save Port ${p}: ${res.error || "error"}`, "err");
          }
        }
        if (allOk) {
          toast("Settings saved to non-volatile memory (@CUSSAV)", "ok");
          closeUnsaved();
          performDisconnect();
        }
      } finally {
        saveBtn.disabled = false;
        saveBtn.textContent = "Save to Device & Disconnect";
      }
    };

    // Connect form
    $("connect-form").onsubmit = (e) => {
      e.preventDefault();
      const cfg = {
        host: $("conn-host").value.trim(),
        port: parseInt($("conn-port").value, 10) || 8084,
        path: $("conn-path").value.trim() || "/mqtt",
        useTls: true,
        username: $("conn-user").value.trim(),
        password: $("conn-pass").value, // memory only!
        operator: $("conn-operator").value.trim(),
        mode: $("conn-mode").value,
        topicBase: $("conn-base").value.trim(),
        pubTopicTemplate: $("conn-pub-tpl").value.trim() || "port{port}/rx",
        subTopicTemplate: $("conn-sub-tpl").value.trim() || "port{port}/tx",
        spbGroup: $("conn-spb-group").value.trim() || "Pepperl-Fuchs",
        spbNode: $("conn-spb-node").value.trim() || "DeviceMaster",
        timeoutSec: parseFloat($("conn-timeout").value) || 5,
      };
      if (!cfg.host) {
        $("conn-error").textContent = "Please enter the EMQX broker hostname.";
        $("conn-error").classList.remove("hidden");
        return;
      }
      saveNonSecretConfig(cfg);
      toast(`Connecting to wss://${cfg.host}:${cfg.port}${cfg.path}...`, "info");
      mqttClient.connect(cfg);
    };

    renderPage();
    openConnectModal();
  });
})();
