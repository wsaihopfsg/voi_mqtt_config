/* VOI MQTT Static Remote Configurator — GitHub Pages SPA (Zero Backend) */
(function () {
  "use strict";

  const STORAGE_KEY = "voi_mqtt_static_cfg_v1";
  const AI_MANUAL_URL = "https://wsaihopfsg.github.io/voi_formatter/data-formatter-cheatsheet.md";
  const AI_PROXY_URL = "https://voi-formatter.wsaiho.com";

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
    dfmTestInput: "ABcde 123$456876%789035bc8",
    dfmExpectedOutput: "",
    dfmAiPrompt: "",
    dfmAiResult: "",
    dfmAiBusy: false,
    dfmAiStatus: "checking", // "checking" | "online" | "offline"
    dfmAiVerify: null, // { status: "testing"|"passed"|"mismatch"|"error", attempt, maxAttempts, expected, actual, note }
    dfmManualCache: null,
    roiImageBytes: null,
    roiCapturing: false,
    roiDiagnostic: "",
    storedImages: { err1: null, err2: null, last: null },
    storedImagesSelected: "last",
    storedImagesBusy: false,
    storedImagesDiagnostic: "",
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
      useTls: true,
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
        useTls: cfg.useTls !== false,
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

  // ---------------- Transport Clients (MQTT & Direct Web Serial) ----------------
  let activeMode = "mqtt"; // "mqtt" | "serial"
  let serialAbortCtrl = null;

  function makeCommonCallbacks(modeName) {
    return {
      onStatus: (st) => {
        if (activeMode !== modeName) return;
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
        if (activeMode !== modeName) return;
        state.scans.unshift(scan);
        if (state.scans.length > 200) state.scans.pop();
        showScanTicker(scan);
        $("nav-scan-count").textContent = state.scans.length;
        if (getVal("NR1", "SMB", "0") === "1" && isController() && (activeMode === "serial" || scan.port === state.port)) {
          handleMatchCodeCatchScan(scan);
        }
        if (state.page === "results" || state.page === "matchcode" || state.page === "overview" || state.page === "roi") {
          renderPage();
        }
      },
      onLog: (entry) => {
        if (activeMode !== modeName) return;
        state.logs.push(entry);
        if (state.logs.length > 200) state.logs.shift();
        if (state.page === "cli") appendCliLog(entry);
      },
      onLockEvent: (ev) => {
        if (activeMode !== modeName) return;
        if (ev.kind === "claimed") toast(`Controller lock acquired (${ev.holder.operator})`, "ok");
        else if (ev.kind === "takeover") toast("Forced takeover successful — you are now Controller", "ok");
        else if (ev.kind === "released") toast("Released control — switched to Monitor (Read-Only) mode", "info");
        else if (ev.kind === "stepped_down") toast(`Control taken over by ${ev.holder.operator} — now in Monitor (Read-Only) mode`, "err");
        updateChrome();
        renderPage();
      },
    };
  }

  const mqttClient = new window.VoiMqttClient(makeCommonCallbacks("mqtt"));
  const serialClient = new window.VoiSerialClient(makeCommonCallbacks("serial"));

  const TX_PACING_KEY = "voi_tx_pacing_v1";
  function loadTxPacing() {
    try {
      const raw = localStorage.getItem(TX_PACING_KEY);
      if (raw) {
        const obj = JSON.parse(raw);
        if (obj && typeof obj === "object") {
          return {
            chunkSize: Math.max(0, Math.min(4096, parseInt(obj.chunkSize, 10) || 0)),
            delayMs: Math.max(0, Math.min(2000, parseInt(obj.delayMs, 10) || 0)),
          };
        }
      }
    } catch (_) {}
    return { chunkSize: 32, delayMs: 20 };
  }

  let txPacing = loadTxPacing();
  function applyTxPacing(next) {
    txPacing = {
      chunkSize: Math.max(0, Math.min(4096, parseInt(next.chunkSize, 10) || 0)),
      delayMs: Math.max(0, Math.min(2000, parseInt(next.delayMs, 10) || 0)),
    };
    mqttClient.setTxPacing(txPacing);
    serialClient.setTxPacing(txPacing);
    try { localStorage.setItem(TX_PACING_KEY, JSON.stringify(txPacing)); } catch (_) {}
  }
  applyTxPacing(txPacing);

  function activeTransport() {
    return activeMode === "serial" ? serialClient : mqttClient;
  }

  // ---------------- Actions via Active Transport ----------------
  async function sendCmd(command, permanent = false) {
    if (!isController()) {
      toast(activeMode === "serial" ? "Serial port not connected." : "Monitor (Read-Only) mode — click Take Control to edit.", "err");
      return { ok: false };
    }
    const res = await activeTransport().sendCommand(state.port, command, permanent);
    if (res.ok) toast(`Sent: ${command}`, "ok");
    else toast(res.error || `Command failed (${res.status}): ${command}`, "err");
    return res;
  }

  async function triggerRaw(payload) {
    if (!isController()) {
      toast(activeMode === "serial" ? "Serial port not connected." : "Monitor (Read-Only) mode — click Take Control to trigger.", "err");
      return;
    }
    try {
      await activeTransport().sendRawTrigger(state.port, payload);
      toast(`Sent raw trigger: ${payload}`, "ok");
    } catch (e) {
      toast(e.message, "err");
    }
  }

  let navToken = 0;

  function setPageSyncIndicator(active, label = "Syncing...") {
    const actions = document.querySelector("#page-container .page-actions");
    if (!actions) return;
    let badge = actions.querySelector(".page-sync-badge");
    if (active) {
      if (!badge) {
        badge = document.createElement("span");
        badge.className = "pill pill-info page-sync-badge";
        actions.prepend(badge);
      }
      badge.textContent = label;
    } else if (badge) {
      badge.remove();
    }
  }

  async function syncGroup(group, silent = false, expectedToken = null) {
    if (!isController()) {
      if (!silent) toast(activeMode === "serial" ? "Connect to serial port first." : "Take Control first to query settings from VOI.", "info");
      return;
    }
    if (!silent) toast(`Syncing ${group}...`, "info");
    setPageSyncIndicator(true, "Syncing from device...");
    try {
      const res = await activeTransport().syncGroup(state.port, group);
      if (res.values) {
        Object.entries(res.values).forEach(([pid, attrs]) => {
          state.values[pid] = { ...(state.values[pid] || {}), ...attrs };
        });
      }
      // On Data Formatting sync, also pull active DFM sequence from reader (DFMQCU)
      if (group === "formatting") {
        try {
          const VP = window.VoiProtocol;
          const dfmRes = await activeTransport().queryParameter(state.port, VP.COMMANDS.GET_DATA_FORMAT_STRINGS, "none", "current", 2.5);
          if (dfmRes.ok && dfmRes.raw) {
            const dfmStr = VP.extractDataString(dfmRes.raw, VP.COMMANDS.GET_DATA_FORMAT_STRINGS);
            const fmts = VP.splitFormatStrings(dfmStr);
            if (fmts.length > 0 && fmts[0]) {
              const parsed = parseDfmHexToSteps(fmts[0]);
              if (parsed.length > 0) state.dfmSteps = parsed;
            } else if (dfmStr && dfmStr.includes("Data Format")) {
              state.dfmSteps = [];
            }
          }
        } catch (_) {}
      }
      state.syncedPages.add(`${activeMode}:${state.port}:${group}`);
      if (!silent) {
        if (res.errors?.length) toast(`Synced with ${res.errors.length} timeout/error(s)`, "err");
        else toast(`Synced ${group}`, "ok");
      }
    } finally {
      if (expectedToken === null || expectedToken === navToken) {
        setPageSyncIndicator(false);
        renderPage();
      }
    }
  }

  async function doSaveSettings() {
    if (!isController()) return toast(activeMode === "serial" ? "Serial port not connected." : "Monitor (Read-Only) mode — click Take Control first.", "err");
    toast("Saving settings to non-volatile memory...", "info");
    const res = await activeTransport().saveSettingsOnDevice(state.port);
    if (res.ok) toast("Settings saved to non-volatile memory (@CUSSAV)", "ok");
    else toast(res.error || "Save failed", "err");
    if (state.page === "actions") renderPage();
  }

  // ---------------- Chrome / Top Bar / Lock Banner ----------------
  function showScanTicker(scan) {
    const ticker = $("scan-ticker");
    ticker.classList.remove("hidden");
    $("ticker-port").textContent = activeMode === "serial" ? "COM" : `P${scan.port}`;
    $("ticker-value").textContent = scan.data;
    $("ticker-time").textContent = scan.time;
    ticker.classList.remove("flash-highlight");
    void ticker.offsetWidth;
    ticker.classList.add("flash-highlight");
  }

  function updateChrome() {
    const st = state.status;
    if (!st) return;

    const isSerial = activeMode === "serial";
    const pBroker = $("pill-broker");
    pBroker.className = st.brokerConnected ? "pill pill-ok" : "pill pill-err";
    pBroker.textContent = isSerial
      ? (st.brokerConnected ? "Serial: Connected" : "Serial: Offline")
      : (st.brokerConnected ? "Broker: Connected" : "Broker: Offline");

    const pGw = $("pill-gateway");
    if (isSerial) {
      const sc = st.serialConfig || serialClient.connectionOptions;
      pGw.className = st.brokerConnected ? "pill pill-ok hide-xs" : "pill pill-neutral hide-xs";
      pGw.textContent = `${sc.baudRate} 8N${sc.stopBits}`;
    } else if (st.gatewayOnline === true) {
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
    pMode.textContent = isSerial ? "COM / tty" : (st.config?.mode === "sparkplug" ? "Sparkplug B" : "MQTT JSON");

    // Port selector (hidden in Direct Serial mode)
    const portPicker = $("port-select").closest(".port-picker");
    if (portPicker) portPicker.classList.toggle("hidden", isSerial);
    if (!isSerial) {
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
    }

    const dirty = !!(st.dirtyPorts && st.dirtyPorts[state.port]);
    $("dirty-dot").classList.toggle("hidden", !dirty);

    // Controller / Monitor Lock Banner (MQTT only)
    const banner = $("lock-banner");
    const badge = $("lock-badge");
    const text = $("lock-text");
    const btnClaim = $("btn-claim-control");
    const btnForce = $("btn-force-takeover");
    const btnRelease = $("btn-release-control");

    if (isSerial) {
      banner.classList.add("hidden");
      document.body.classList.toggle("monitor-mode", !st.brokerConnected);
      return;
    }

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
    if (window.VoiImageCanvas) {
      ["roi-canvas", "img-thumb-err1", "img-thumb-err2", "img-thumb-last", "img-selected-canvas"]
        .forEach((id) => window.VoiImageCanvas.disposeCanvas(id));
    }
    const c = $("page-container");
    switch (state.page) {
      case "overview": c.innerHTML = renderOverview(); bindOverview(); break;
      case "results": c.innerHTML = renderResults(); bindResults(); break;
      case "symbologies": c.innerHTML = renderSymbologies(); bindSymbologies(); break;
      case "trigger": c.innerHTML = renderTrigger(); bindTrigger(); break;
      case "performance": c.innerHTML = renderPerformance(); bindPerformance(); break;
      case "roi": c.innerHTML = renderRoi(); bindRoi(); break;
      case "images": c.innerHTML = renderImages(); bindImages(); break;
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
    const isSerial = activeMode === "serial";
    const lockText = st.isController
      ? `You (${cfg.operator || st.clientId})`
      : (st.lockHolder?.operator || "None (Free)");

    const headerTitle = isSerial ? "Overview & Direct Serial Connection" : "Overview & MQTT Connection";
    const headerSub = isSerial
      ? `Direct Web Serial (COM / tty) &rarr; <code>${esc(st.serialSummary || "Not connected")}</code>`
      : `Pure static HTML/JS &rarr; MQTT ${cfg.useTls === false ? "WS" : "WSS"} (<code>${esc(cfg.host || "not configured")}:${esc(cfg.port || 8084)}</code>) &rarr; ICDM-RX/TCP`;

    const leftCard = isSerial
      ? `
        <div class="card">
          <div class="card-title">
            <span>Direct Serial Connection (COM / tty)</span>
            <span class="pill ${st.brokerConnected ? "pill-ok" : "pill-neutral"}">${st.brokerConnected ? "Connected" : "Disconnected"}</span>
          </div>
          <div class="table-wrap">
            <table>
              <tr><th>Transport</th><td>Web Serial API (Local RS-232)</td></tr>
              <tr><th>Serial Config</th><td><code>${esc(st.serialSummary || "—")}</code></td></tr>
              <tr><th>Control Mode</th><td>Direct (Local Exclusive)</td></tr>
              <tr><th>VOI Product</th><td>${esc(dev["Product Name"] || dev.ProductName || "Click Query VOI")}</td></tr>
              <tr><th>Firmware</th><td>${esc(dev["Firmware Version"] || "—")}</td></tr>
            </table>
          </div>
        </div>`
      : `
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
        </div>`;

    return `
      <div class="page-header">
        <div>
          <h1>${headerTitle}</h1>
          <p>${headerSub}</p>
        </div>
        <div class="page-actions">
          <button class="btn btn-secondary" id="btn-ov-broker">${isSerial ? "Connection Settings" : "Broker Settings"}</button>
          <button class="btn btn-secondary controller-only" id="btn-query-voi" ${roAttr()}>Query VOI (QRYSYS)</button>
          ${st.brokerConnected
            ? `<button class="btn btn-danger" id="btn-broker-toggle">Disconnect</button>`
            : `<button class="btn btn-primary" id="btn-broker-toggle">Connect</button>`}
        </div>
      </div>

      ${st.lastError ? `<div class="alert alert-warn"><strong>${isSerial ? "Serial notice" : "Broker notice"}:</strong> ${esc(st.lastError)}</div>` : ""}

      <div class="grid-2">
        ${leftCard}

        <div class="card">
          <div class="card-title">
            <span>${isSerial ? "Live Barcode Stream" : "Live Barcode Stream (Multi-Subscriber)"}</span>
            <button class="btn btn-secondary btn-sm controller-only" id="btn-soft-trigger" ${roAttr()}>SCNTRG1</button>
          </div>
          <p class="muted small">${isSerial
            ? "Live barcode scans received directly over RS-232 / USB-Serial."
            : "All connected browsers/phones receive live barcode scans simultaneously, even in <strong>Monitor (Read-Only)</strong> mode."}</p>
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
      toast("Querying VOI (QRYSYS)...", "info");
      const res = await activeTransport().queryDeviceInfo(state.port);
      toast(res.ok ? "VOI device info updated" : (res.error || "QRYSYS failed"), res.ok ? "ok" : "err");
      renderPage();
    };
    $("btn-broker-toggle").onclick = () => {
      if (state.status?.brokerConnected) {
        requestDisconnect();
      } else if (activeMode === "mqtt" && mqttClient.config && mqttClient.config.host) {
        const scheme = mqttClient.config.useTls !== false ? "wss" : "ws";
        toast(`Connecting to ${scheme}://${mqttClient.config.host}:${mqttClient.config.port}${mqttClient.config.path}...`, "info");
        mqttClient.connect(mqttClient.config);
        checkAiAvailability(false);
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

  async function performDisconnect() {
    await activeTransport().disconnect(true);
    toast(activeMode === "serial" ? "Disconnected from serial port" : "Disconnected from MQTT broker", "info");
  }

  function requestDisconnect() {
    const dirtyPorts = getDirtyPorts();
    if (dirtyPorts.length > 0 && isController()) {
      const targetLabel = activeMode === "serial"
        ? `the connected serial device (${state.status?.serialSummary || "COM / tty"})`
        : dirtyPorts.map((p) => `Port ${p}`).join(", ");
      $("unsaved-modal-msg").innerHTML =
        `You have unsaved temporary (<code>#</code>) changes on <strong>${esc(targetLabel)}</strong>. Would you like to save them to non-volatile memory before disconnecting?`;
      $("unsaved-modal").classList.remove("hidden");
      return;
    }
    performDisconnect();
  }

  // 2. READ RESULTS
  function renderResults() {
    const isSerial = activeMode === "serial";
    const rows = state.scans.map((s) => `
      <tr>
        <td class="col-time">
          <div class="res-time">${esc(s.time)}</div>
          <div class="res-date">${esc(s.date)}</div>
        </td>
        <td class="col-port"><span class="pill pill-info res-port-pill">${isSerial ? "COM" : esc(s.port)}</span></td>
        <td class="col-result"><code>${esc(s.data)}</code></td>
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
          <table class="results-table">
            <thead><tr><th class="col-time">Time</th><th class="col-port">Port</th><th class="col-result">Result</th></tr></thead>
            <tbody>${rows || '<tr><td colspan="3" class="muted">Waiting for barcode scans...</td></tr>'}</tbody>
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
    document.querySelectorAll(".tab-btn").forEach((b) => {
      b.onclick = () => {
        state.symTab = b.dataset.tab;
        renderPage();
        if (isController()) {
          const token = ++navToken;
          syncGroup(state.symTab, true, token);
        }
      };
    });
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
  let lastOrtNonZero = 3000;
  let lastSenIstNonZero = 200;

  function renderTrigger() {
    const dis = roAttr();
    const mode = getVal("SCN", "MOD", "2");
    const isLevel = mode === "0";
    const showOrt = mode === "0" || mode === "2" || mode === "4";
    const showSen = mode === "2";
    const showRrd = mode === "2" || mode === "3";

    const tce = getVal("SCN", "TCE", "0") === "1";
    const tctAscii = hexToAscii(getVal("SCN", "TCT", ""));
    const ort = parseInt(getVal("ORT", "SET", "3000"), 10) || 0;
    const ortEnabled = ort > 0;
    if (ort > 0) lastOrtNonZero = ort;

    const senIst = parseInt(getVal("SEN", "IST", "200"), 10) || 0;
    const senIstEnabled = senIst > 0;
    if (senIst > 0) lastSenIstNonZero = senIst;
    const senTrg = getVal("SEN", "TRG", "2");
    const senLvl = getVal("SEN", "LVL", "2");
    const senIrl = getVal("SEN", "IRL", "2");
    const rrdEna = getVal("RRD", "ENA", "0") === "1";
    const rrdDur = getVal("RRD", "DUR", "1500");
    const rrdRen = getVal("RRD", "REN", "0") === "1";
    const modes = [["0","Level"],["2","Sense"],["3","Continuous"],["4","Pulse"],["7","Multi-Session"]];

    const levelSerialHtml = isLevel ? `
      <div class="switch-row" style="margin-top:14px;">
        <div><strong>Enable Serial Trigger Commands (<code>SCNTCE</code>)</strong><div class="small muted">Allows software Start Scan command over serial / MQTT</div></div>
        <label class="switch"><input type="checkbox" id="trg-tce" ${tce ? "checked" : ""} ${dis} /><span class="slider"></span></label>
      </div>
      ${tce ? `
        <div class="field" style="margin-top:10px;max-width:360px;">
          <label>Start Scan Command (<code>SCNTCT</code> &mdash; ASCII or %XX hex)</label>
          <input type="text" id="trg-tct" value="${esc(tctAscii)}" placeholder="e.g. *T" ${dis} />
        </div>
      ` : ""}
    ` : "";

    const ortCardHtml = showOrt ? `
      <div class="card">
        <div class="card-title"><span>Timeout (<code>ORTSET</code>)</span></div>
        <p class="muted small" style="margin:0 0 8px;">Set the maximum time a decode session continues during a scan attempt. When switched off, the timeout is infinite.</p>
        ${isLevel ? `<div class="alert alert-info" style="margin-bottom:10px;">This parameter is only needed when using <strong>Level Mode</strong> with a software trigger.</div>` : ""}
        <div class="grid-2" style="align-items:center;">
          <div class="switch-row">
            <span>Decode session timeout</span>
            <label class="switch"><input type="checkbox" id="trg-ort-ena" ${ortEnabled ? "checked" : ""} ${dis} /><span class="slider"></span></label>
          </div>
          ${ortEnabled ? `
            <div class="field">
              <label>Decode session timeout value (ms)</label>
              <input type="number" id="trg-ort" min="1" max="3600000" value="${ort}" ${dis} />
            </div>
          ` : `<div class="small muted">Infinite (<code>0</code> ms)</div>`}
        </div>
      </div>
    ` : "";

    const rrdCardHtml = showRrd ? `
      <div class="card">
        <div class="card-title"><span>Reread Timeout (<code>RRD</code>)</span></div>
        <div class="switch-row"><span>Enable Reread Timeout</span><label class="switch"><input type="checkbox" id="trg-rrd-ena" ${rrdEna ? "checked" : ""} ${dis} /><span class="slider"></span></label></div>
        <div class="grid-2" style="margin-top:8px;">
          <div class="field"><label>Duration (ms)</label><input type="number" id="trg-rrd-dur" min="1" max="3600000" value="${esc(rrdDur)}" ${(!rrdEna || dis) ? "disabled" : ""} /></div>
          <div class="switch-row" style="align-self:end;"><span>No Double Reading</span><label class="switch"><input type="checkbox" id="trg-rrd-ren" ${rrdRen ? "checked" : ""} ${(!rrdEna || dis) ? "disabled" : ""} /><span class="slider"></span></label></div>
        </div>
      </div>
    ` : "";

    const senCardHtml = showSen ? `
      <div class="card">
        <div class="card-title"><span>Sensitivity (<code>SEN</code>)</span></div>
        <p class="muted small" style="margin:0 0 10px;">Specify how sensitively the scanner responds to changes in captured images or IR proximity, and how long it adapts to ambient light after a decode.</p>
        <div class="grid-2" style="align-items:center;margin-bottom:12px;">
          <div class="switch-row">
            <span>Image stabilization timeout</span>
            <label class="switch"><input type="checkbox" id="trg-sen-ist-ena" ${senIstEnabled ? "checked" : ""} ${dis} /><span class="slider"></span></label>
          </div>
          ${senIstEnabled ? `
            <div class="field">
              <label>Image stabilization timeout value (ms)</label>
              <input type="number" id="trg-sen-ist" min="1" max="3000" value="${senIst}" ${dis} />
            </div>
          ` : `<div class="small muted">Disabled (<code>0</code> ms)</div>`}
        </div>
        <div class="grid-3" style="align-items:end;">
          <div class="field">
            <label>Trigger Source (<code>SENTRG</code>)</label>
            <div class="seg-group">
              <button class="seg-btn ${senTrg === "0" ? "active" : ""}" data-sentrg="0" ${dis}>Image Change</button>
              <button class="seg-btn ${senTrg === "1" ? "active" : ""}" data-sentrg="1" ${dis}>IR Proximity</button>
              <button class="seg-btn ${senTrg === "2" ? "active" : ""}" data-sentrg="2" ${dis}>Both</button>
            </div>
          </div>
          ${(senTrg === "0" || senTrg === "2") ? `
            <div class="field"><label>Image change sensitivity (1&ndash;20)</label><input type="number" id="trg-sen-lvl" min="1" max="20" value="${esc(senLvl)}" ${dis} /></div>
          ` : ""}
          ${(senTrg === "1" || senTrg === "2") ? `
            <div class="field"><label>IR proximity sensitivity (1&ndash;10)</label><input type="number" id="trg-sen-irl" min="1" max="10" value="${esc(senIrl)}" ${dis} /></div>
          ` : ""}
        </div>
      </div>
    ` : "";

    return `
      <div class="page-header">
        <div><h1>Trigger Mode</h1><p>Scan mode, software trigger settings, and mode-specific timeouts</p></div>
        <div class="page-actions">
          <button class="btn btn-secondary controller-only" id="btn-sync-trigger" ${dis}>Sync from Device</button>
          ${isLevel ? `<button class="btn btn-primary controller-only" id="btn-trig-now" ${dis}>&#9654; Trigger</button>` : ""}
        </div>
      </div>
      <div class="card">
        <div class="card-title"><span>Scan Mode (<code>SCNMOD</code>)</span></div>
        <div class="seg-group">${modes.map(([v, l]) => `<button class="seg-btn ${mode === v ? "active" : ""}" data-scnmod="${v}" ${dis}>${l}</button>`).join("")}</div>
        ${levelSerialHtml}
      </div>
      ${ortCardHtml}
      ${senCardHtml}
      ${rrdCardHtml}
    `;
  }

  function bindTrigger() {
    $("btn-sync-trigger").onclick = () => syncGroup("trigger");
    const trigBtn = $("btn-trig-now");
    if (trigBtn) trigBtn.onclick = () => sendCmd("SCNTRG1");

    document.querySelectorAll("[data-scnmod]").forEach((b) => {
      b.onclick = async () => { setValLocal("SCN", "MOD", b.dataset.scnmod); renderPage(); await sendCmd(`SCNMOD${b.dataset.scnmod}`); };
    });

    const tceEl = $("trg-tce");
    if (tceEl) {
      tceEl.onchange = async (e) => {
        const v = e.target.checked ? "1" : "0";
        setValLocal("SCN", "TCE", v);
        renderPage();
        await sendCmd(`SCNTCE${v}`);
      };
    }

    const tctEl = $("trg-tct");
    if (tctEl) {
      tctEl.onchange = async (e) => {
        const hex = asciiToHex(e.target.value);
        setValLocal("SCN", "TCT", hex);
        await sendCmd(`SCNTCT${hex}`);
      };
    }

    const ortEnaEl = $("trg-ort-ena");
    if (ortEnaEl) {
      ortEnaEl.onchange = async (e) => {
        const val = e.target.checked ? Math.max(1, lastOrtNonZero || 3000) : 0;
        setValLocal("ORT", "SET", String(val));
        renderPage();
        await sendCmd(`ORTSET${val}`);
      };
    }

    const ortEl = $("trg-ort");
    if (ortEl) {
      ortEl.onchange = async (e) => {
        const val = Math.max(1, Math.min(3600000, parseInt(e.target.value, 10) || 3000));
        lastOrtNonZero = val;
        setValLocal("ORT", "SET", String(val));
        await sendCmd(`ORTSET${val}`);
      };
    }

    if ($("trg-rrd-ena")) {
      const sendRrd = () => {
        const ena = $("trg-rrd-ena").checked ? "1" : "0";
        const dur = $("trg-rrd-dur").value || "1500";
        const ren = $("trg-rrd-ren").checked ? "1" : "0";
        setValLocal("RRD", "ENA", ena); setValLocal("RRD", "DUR", dur); setValLocal("RRD", "REN", ren);
        sendCmd(`RRDENA${ena},DUR${dur},REN${ren}`); renderPage();
      };
      $("trg-rrd-ena").onchange = sendRrd; $("trg-rrd-dur").onchange = sendRrd; $("trg-rrd-ren").onchange = sendRrd;
    }

    if ($("trg-sen-ist-ena")) {
      const sendSen = (override = {}) => {
        const ist = override.ist !== undefined ? String(override.ist) : getVal("SEN", "IST", "200");
        const trg = override.trg !== undefined ? String(override.trg) : getVal("SEN", "TRG", "2");
        const lvl = $("trg-sen-lvl") ? ($("trg-sen-lvl").value || "2") : getVal("SEN", "LVL", "2");
        const irl = $("trg-sen-irl") ? ($("trg-sen-irl").value || "2") : getVal("SEN", "IRL", "2");
        setValLocal("SEN", "IST", ist); setValLocal("SEN", "TRG", trg); setValLocal("SEN", "LVL", lvl); setValLocal("SEN", "IRL", irl);
        sendCmd(`SENIST${ist},TRG${trg},LVL${lvl},IRL${irl}`);
      };
      $("trg-sen-ist-ena").onchange = (e) => {
        const val = e.target.checked ? Math.max(1, lastSenIstNonZero || 200) : 0;
        sendSen({ ist: val });
        renderPage();
      };
      if ($("trg-sen-ist")) {
        $("trg-sen-ist").onchange = (e) => {
          const val = Math.max(1, Math.min(3000, parseInt(e.target.value, 10) || 200));
          lastSenIstNonZero = val;
          sendSen({ ist: val });
        };
      }
      document.querySelectorAll("[data-sentrg]").forEach((b) => {
        b.onclick = () => {
          sendSen({ trg: b.dataset.sentrg });
          renderPage();
        };
      });
      if ($("trg-sen-lvl")) $("trg-sen-lvl").onchange = () => sendSen();
      if ($("trg-sen-irl")) $("trg-sen-irl").onchange = () => sendSen();
    }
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

  // 6. ROI (Interactive Canvas + Capture Image)
  function renderRoi() {
    const dis = roAttr();
    const ena = getVal("CAD", "ENA", "0") === "1";
    const top = parseInt(getVal("CAD", "TOP", "0"), 10) || 0;
    const bot = parseInt(getVal("CAD", "BOT", "100"), 10) || 100;
    const lef = parseInt(getVal("CAD", "LEF", "0"), 10) || 0;
    const rig = parseInt(getVal("CAD", "RIG", "100"), 10) || 100;
    const latestScan = state.scans[0] ? esc(state.scans[0].data) : '<span class="muted">No scans yet</span>';

    return `
      <div class="page-header">
        <div><h1>Region of Interest (ROI)</h1><p>Capture reader image (<code>IMGGET</code>) and drag/resize the ROI window (<code>CAD</code>)</p></div>
        <div class="page-actions">
          <button class="btn btn-secondary controller-only" id="btn-sync-roi" ${dis}>Sync from Device</button>
        </div>
      </div>

      ${state.roiDiagnostic ? `<div class="alert alert-warn"><strong>Image Capture Notice:</strong> ${esc(state.roiDiagnostic)}</div>` : ""}

      <div class="grid-2" style="align-items:start;">
        <div class="card">
          <div class="card-title">
            <span>Control Image & Interactive ROI</span>
            <span class="pill ${ena ? "pill-ok" : "pill-neutral"}">${ena ? "ROI Active" : "Full Frame"}</span>
          </div>
          <div class="canvas-stage">
            <canvas id="roi-canvas" width="640" height="480"></canvas>
            <div id="roi-capture-overlay" class="canvas-overlay-status ${state.roiCapturing ? "" : "hidden"}">
              <div class="spinner-ring"></div>
              <div id="roi-capture-text">Capturing image...</div>
            </div>
          </div>
          <div class="roi-toolbar">
            <button class="btn btn-secondary btn-sm controller-only" id="btn-roi-trigger" ${dis}>&#9654; Trigger</button>
            <button class="btn btn-primary btn-sm controller-only" id="btn-roi-capture" ${dis || state.roiCapturing ? "disabled" : ""}>&#128247; Capture Image</button>
            <button class="btn btn-secondary btn-sm" id="btn-roi-load-ref">Load Local Image</button>
            <button class="btn btn-secondary btn-sm" id="btn-roi-clear-img">Clear</button>
            <button class="btn btn-secondary btn-sm controller-only" id="btn-roi-max" ${(!ena || dis) ? "disabled" : ""}>Set Max (100%)</button>
            <input type="file" id="roi-ref-file" accept="image/*" class="hidden" />
          </div>
        </div>

        <div style="display:flex;flex-direction:column;gap:14px;">
          <div class="card">
            <div class="switch-row">
              <strong>Enable ROI Decoding (<code>CADENA</code>)</strong>
              <label class="switch"><input type="checkbox" id="roi-ena" ${ena ? "checked" : ""} ${dis} /><span class="slider"></span></label>
            </div>
            <p class="muted small" style="margin:6px 0 10px;">Drag edges/corners on the canvas or enter exact percentages below. Changes commit immediately to RAM (<code>#</code>).</p>
            <div class="grid-2">
              <div class="field"><label>Top (%)</label><input type="number" id="roi-top" min="0" max="99" value="${top}" ${(!ena || dis) ? "disabled" : ""} /></div>
              <div class="field"><label>Bottom (%)</label><input type="number" id="roi-bot" min="1" max="100" value="${bot}" ${(!ena || dis) ? "disabled" : ""} /></div>
              <div class="field"><label>Left (%)</label><input type="number" id="roi-lef" min="0" max="99" value="${lef}" ${(!ena || dis) ? "disabled" : ""} /></div>
              <div class="field"><label>Right (%)</label><input type="number" id="roi-rig" min="1" max="100" value="${rig}" ${(!ena || dis) ? "disabled" : ""} /></div>
            </div>
          </div>

          <div class="card">
            <div class="card-title"><span>Latest Reader Result</span></div>
            <div style="font-size:18px;font-weight:700;font-family:monospace;word-break:break-all;">${latestScan}</div>
          </div>
        </div>
      </div>
    `;
  }

  function bindRoi() {
    const CANVAS_W = 640;
    const CANVAS_H = 480;
    const IC = window.VoiImageCanvas;
    const ena = getVal("CAD", "ENA", "0") === "1";
    const topPct = parseInt(getVal("CAD", "TOP", "0"), 10) || 0;
    const botPct = parseInt(getVal("CAD", "BOT", "100"), 10) || 100;
    const lefPct = parseInt(getVal("CAD", "LEF", "0"), 10) || 0;
    const rigPct = parseInt(getVal("CAD", "RIG", "100"), 10) || 100;

    const commitRoiValues = (enabledFlag, t, b, l, r, rerender = false) => {
      const top = Math.max(0, Math.min(99, Math.round(t)));
      const bot = Math.max(top + 1, Math.min(100, Math.round(b)));
      const lef = Math.max(0, Math.min(99, Math.round(l)));
      const rig = Math.max(lef + 1, Math.min(100, Math.round(r)));
      const eStr = enabledFlag ? "1" : "0";
      setValLocal("CAD", "ENA", eStr);
      setValLocal("CAD", "TOP", String(top));
      setValLocal("CAD", "BOT", String(bot));
      setValLocal("CAD", "LEF", String(lef));
      setValLocal("CAD", "RIG", String(rig));
      if ($("roi-top")) $("roi-top").value = top;
      if ($("roi-bot")) $("roi-bot").value = bot;
      if ($("roi-lef")) $("roi-lef").value = lef;
      if ($("roi-rig")) $("roi-rig").value = rig;
      sendCmd(`CADENA${eStr},TOP${top},BOT${bot},LEF${lef},RIG${rig}`);
      if (rerender) renderPage();
    };

    if (IC) {
      const x = (lefPct / 100) * CANVAS_W;
      const y = (topPct / 100) * CANVAS_H;
      const w = Math.max(20, ((rigPct - lefPct) / 100) * CANVAS_W);
      const h = Math.max(20, ((botPct - topPct) / 100) * CANVAS_H);
      IC.initCanvas("roi-canvas", {
        x, y, width: w, height: h,
        showOverlay: ena,
        interactive: isController(),
        placeholderText: "Click Capture Image (IMGGET) or Load Local Image",
        onUpdate: (rx, ry, rw, rh) => {
          if (!$("roi-top")) return;
          $("roi-top").value = Math.round((ry / CANVAS_H) * 100);
          $("roi-bot").value = Math.round(((ry + rh) / CANVAS_H) * 100);
          $("roi-lef").value = Math.round((rx / CANVAS_W) * 100);
          $("roi-rig").value = Math.round(((rx + rw) / CANVAS_W) * 100);
        },
        onCommit: (rx, ry, rw, rh) => {
          commitRoiValues(
            true,
            (ry / CANVAS_H) * 100,
            ((ry + rh) / CANVAS_H) * 100,
            (rx / CANVAS_W) * 100,
            ((rx + rw) / CANVAS_W) * 100,
            false
          );
        },
      });
      if (state.roiImageBytes && state.roiImageBytes.length > 0) {
        IC.setImageFromBytes("roi-canvas", state.roiImageBytes);
      }
    }

    $("btn-sync-roi").onclick = () => syncGroup("roi");
    $("btn-roi-trigger").onclick = () => sendCmd("SCNTRG1");

    $("btn-roi-capture").onclick = async () => {
      if (state.roiCapturing) return;
      state.roiCapturing = true;
      state.roiDiagnostic = "";
      const overlay = $("roi-capture-overlay");
      const overlayTxt = $("roi-capture-text");
      if (overlay) overlay.classList.remove("hidden");
      if (overlayTxt) overlayTxt.textContent = "Requesting image (IMGGET0T1R2F1Q99I)...";
      $("btn-roi-capture").disabled = true;

      try {
        const res = await activeTransport().getImage(state.port, 0, 99, {
          onProgress: ({ bytes, chunks }) => {
            if (overlayTxt) {
              const kb = (bytes / 1024).toFixed(1);
              overlayTxt.textContent = `Receiving image... ${kb} KB (${chunks} chunk${chunks === 1 ? "" : "s"})`;
            }
          },
        });
        if (res.ok && res.imageData && res.imageData.length > 0) {
          state.roiImageBytes = new Uint8Array(res.imageData);
          state.storedImages.last = new Uint8Array(res.imageData);
          if (IC) IC.setImageFromBytes("roi-canvas", state.roiImageBytes);
          toast(`Image captured (${(res.imageData.length / 1024).toFixed(1)} KB ${res.ext.toUpperCase()})`, "ok");
        } else {
          state.roiDiagnostic = res.error || "No valid image received from reader.";
          toast(state.roiDiagnostic, "err");
        }
      } catch (err) {
        state.roiDiagnostic = err.message || String(err);
        toast(`Image capture failed: ${state.roiDiagnostic}`, "err");
      } finally {
        state.roiCapturing = false;
        if (state.page === "roi") renderPage();
      }
    };

    $("btn-roi-load-ref").onclick = () => $("roi-ref-file").click();
    $("roi-ref-file").onchange = async (e) => {
      const file = e.target.files?.[0];
      if (!file || !IC) return;
      try {
        const bytes = await IC.setImageFromFile("roi-canvas", file);
        state.roiImageBytes = bytes;
        state.roiDiagnostic = "";
        toast(`Loaded local reference image (${file.name})`, "ok");
      } catch (err) {
        toast(`Failed to load image: ${err.message}`, "err");
      } finally {
        e.target.value = "";
      }
    };

    $("btn-roi-clear-img").onclick = () => {
      state.roiImageBytes = null;
      state.roiDiagnostic = "";
      if (IC) IC.clearImage("roi-canvas");
    };

    $("btn-roi-max").onclick = () => {
      if (IC) IC.setRectangleSize("roi-canvas", 0, 0, CANVAS_W, CANVAS_H, true);
      else commitRoiValues(true, 0, 100, 0, 100, true);
    };

    const onInputChange = () => {
      const en = $("roi-ena").checked;
      const t = parseInt($("roi-top").value, 10) || 0;
      const b = parseInt($("roi-bot").value, 10) || 100;
      const l = parseInt($("roi-lef").value, 10) || 0;
      const r = parseInt($("roi-rig").value, 10) || 100;
      commitRoiValues(en, t, b, l, r, true);
    };
    ["roi-ena", "roi-top", "roi-bot", "roi-lef", "roi-rig"].forEach((id) => { $(id).onchange = onInputChange; });
  }

  // 6b. STORED IMAGES (Error Image 1, Error Image 2, Last Image)
  function renderImages() {
    const dis = roAttr();
    const busy = state.storedImagesBusy;
    const sel = state.storedImagesSelected;
    const slots = [
      { key: "err1", no: 1, title: "Error Image 1", canvasId: "img-thumb-err1" },
      { key: "err2", no: 2, title: "Error Image 2", canvasId: "img-thumb-err2" },
      { key: "last", no: 99, title: "Last Image", canvasId: "img-thumb-last" },
    ];
    const selBytes = state.storedImages[sel];

    const slotCards = slots.map((s) => {
      const bytes = state.storedImages[s.key];
      const meta = bytes && bytes.length > 0
        ? `${(bytes.length / 1024).toFixed(1)} KB`
        : "Not captured";
      return `
        <div class="image-slot-card ${sel === s.key ? "is-selected" : ""}" data-img-slot="${s.key}">
          <div class="image-slot-header">
            <span>${esc(s.title)}</span>
            <button type="button" class="btn btn-secondary btn-sm controller-only img-slot-fetch" data-slot-key="${s.key}" data-slot-no="${s.no}" ${dis || busy ? "disabled" : ""}>Capture</button>
          </div>
          <div class="canvas-stage">
            <canvas id="${s.canvasId}" width="240" height="180"></canvas>
          </div>
          <div class="image-slot-meta">Slot #${s.no} &middot; ${esc(meta)}</div>
        </div>
      `;
    }).join("");

    return `
      <div class="page-header">
        <div><h1>Stored Images</h1><p>Retrieve buffered reader images via <code>IMGGET</code> (Error 1, Error 2, Last Image)</p></div>
        <div class="page-actions">
          <button class="btn btn-primary controller-only" id="btn-img-capture-all" ${dis || busy ? "disabled" : ""}>&#128247; Capture All 3</button>
          <button class="btn btn-secondary" id="btn-img-save" ${!(selBytes && selBytes.length) ? "disabled" : ""}>Save Selected Image</button>
        </div>
      </div>

      ${state.storedImagesDiagnostic ? `<div class="alert alert-warn"><strong>Transfer Diagnostic:</strong> ${esc(state.storedImagesDiagnostic)}</div>` : ""}

      <div class="card">
        <div class="card-title">
          <span>Reader Image Slots</span>
          <span id="img-progress-pill" class="pill ${busy ? "pill-info" : "pill-neutral"}">${busy ? "Transferring..." : "Click a thumbnail to preview"}</span>
        </div>
        <div class="images-thumb-grid">${slotCards}</div>
      </div>

      <div class="card">
        <div class="card-title">
          <span>Selected Image Preview</span>
          <span class="muted small">${selBytes && selBytes.length ? `${(selBytes.length / 1024).toFixed(1)} KB` : "No image selected"}</span>
        </div>
        <div class="canvas-stage" style="max-width:720px;margin:0 auto;">
          <canvas id="img-selected-canvas" width="660" height="495"></canvas>
        </div>
      </div>
    `;
  }

  function bindImages() {
    const IC = window.VoiImageCanvas;
    const slotMeta = [
      { key: "err1", no: 1, title: "Error Image 1", canvasId: "img-thumb-err1" },
      { key: "err2", no: 2, title: "Error Image 2", canvasId: "img-thumb-err2" },
      { key: "last", no: 99, title: "Last Image", canvasId: "img-thumb-last" },
    ];

    if (IC) {
      for (const s of slotMeta) {
        IC.initCanvas(s.canvasId, { showOverlay: false, interactive: false, placeholderText: "No image" });
        if (state.storedImages[s.key] && state.storedImages[s.key].length > 0) {
          IC.setImageFromBytes(s.canvasId, state.storedImages[s.key]);
        }
      }
      IC.initCanvas("img-selected-canvas", {
        showOverlay: false,
        interactive: false,
        placeholderText: "Capture an image and click a thumbnail above to preview",
      });
      const selBytes = state.storedImages[state.storedImagesSelected];
      if (selBytes && selBytes.length > 0) {
        IC.setImageFromBytes("img-selected-canvas", selBytes);
      }
    }

    const fetchSlots = async (targets) => {
      if (state.storedImagesBusy) return;
      state.storedImagesBusy = true;
      state.storedImagesDiagnostic = "";
      renderPage();

      let okCount = 0;
      const errors = [];
      try {
        for (const t of targets) {
          const pill = $("img-progress-pill");
          if (pill) pill.textContent = `Capturing ${t.title}...`;
          const res = await activeTransport().getImage(state.port, 0, t.no, {
            onProgress: ({ bytes, chunks }) => {
              const p = $("img-progress-pill");
              if (p) p.textContent = `${t.title}: ${(bytes / 1024).toFixed(1)} KB (${chunks} chunk${chunks === 1 ? "" : "s"})`;
            },
          });
          if (res.ok && res.imageData && res.imageData.length > 0) {
            state.storedImages[t.key] = new Uint8Array(res.imageData);
            if (t.key === "last") state.roiImageBytes = new Uint8Array(res.imageData);
            state.storedImagesSelected = t.key;
            okCount++;
          } else {
            errors.push(`${t.title}: ${res.error || "No image"}`);
          }
        }
        if (errors.length > 0) {
          state.storedImagesDiagnostic = errors.join(" | ");
        }
        if (okCount > 0) {
          toast(`Captured ${okCount}/${targets.length} image(s)`, "ok");
        } else {
          toast(errors[0] || "No images received", "err");
        }
      } catch (err) {
        state.storedImagesDiagnostic = err.message || String(err);
        toast(`Capture error: ${state.storedImagesDiagnostic}`, "err");
      } finally {
        state.storedImagesBusy = false;
        if (state.page === "images") renderPage();
      }
    };

    $("btn-img-capture-all").onclick = () => fetchSlots(slotMeta);

    document.querySelectorAll(".img-slot-fetch").forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const key = btn.dataset.slotKey;
        const found = slotMeta.find((s) => s.key === key);
        if (found) fetchSlots([found]);
      };
    });

    document.querySelectorAll(".image-slot-card").forEach((card) => {
      card.onclick = () => {
        state.storedImagesSelected = card.dataset.imgSlot;
        renderPage();
      };
    });

    $("btn-img-save").onclick = () => {
      const bytes = state.storedImages[state.storedImagesSelected];
      if (!bytes || !bytes.length) return toast("No image selected to save", "err");
      const { mimeType, ext } = IC ? IC.detectMime(bytes) : { mimeType: "image/jpeg", ext: "jpg" };
      const filename = `VOI_${state.storedImagesSelected}_${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.${ext}`;
      const blob = new Blob([bytes], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast(`Saved ${filename}`, "ok");
    };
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
        case "E9": { const t = Math.max(0, (data.length - ptr) - n); out.push(...data.slice(ptr, ptr + t)); ptr = data.length; break; }
        case "B3": out.push(..."[Symbology]"); break;
        case "B4": out.push(...String(data.length)); break;
        case "F5": ptr = Math.min(data.length, ptr + n); break;
        case "F6": ptr = Math.max(0, ptr - n); break;
        case "F7": ptr = 0; break;
        case "EA": ptr = Math.max(0, data.length - 1); break;
        case "F8": { const i = data.indexOf(String.fromCharCode(h1), ptr); if (i !== -1) ptr = i; break; }
        case "F9": { const i = data.lastIndexOf(String.fromCharCode(h1), ptr); if (i !== -1) ptr = i; break; }
        case "E6": { const ch = String.fromCharCode(h1); for (let i = ptr; i < data.length; i++) { if (data[i] !== ch) { ptr = i; break; } } break; }
        case "E7": { const ch = String.fromCharCode(h1); for (let i = Math.min(ptr, data.length - 1); i >= 0; i--) { if (data[i] !== ch) { ptr = i; break; } } break; }
        case "FB": { const ch = String.fromCharCode(h1); const tail = data.slice(ptr).filter((c) => c !== ch); data.splice(ptr, data.length - ptr, ...tail); break; }
        case "B0": { const i = data.join("").indexOf(st.str1 || "", ptr); if (i !== -1) ptr = i; break; }
        case "B1": { const i = data.join("").lastIndexOf(st.str1 || "", ptr); if (i !== -1) ptr = i; break; }
        case "BA": { const tail = data.slice(ptr).join(""); const f = st.str1 || ""; const r = st.str2 || ""; if (f) { const rep = n === 0 ? tail.split(f).join(r) : tail.replace(f, r); data.splice(ptr, data.length - ptr, ...Array.from(rep)); } break; }
        case "E4": { const o = String.fromCharCode(h1), nw = String.fromCharCode(h2); for (let i = 0; i < data.length; i++) if (data[i] === o) data[i] = nw; break; }
      }
    }
    return out.map((c) => { const k = c.charCodeAt(0); return (k < 32 || k > 126) ? `%${k.toString(16).toUpperCase().padStart(2, "0")}` : c; }).join("");
  }

  function buildDfmPayload(steps, includeHeader = true) {
    if (!steps.length) return "";
    let body = includeHeader ? "069999999999" : "";
    for (const st of steps) {
      const h1 = (st.hex1 || "00").toUpperCase().padStart(2, "0").slice(-2);
      const h2 = (st.hex2 || "00").toUpperCase().padStart(2, "0").slice(-2);
      const n2 = String(Math.max(0, parseInt(st.num, 10) || 0)).padStart(2, "0");
      body += st.code;
      if (["F1", "F8", "F9", "E6", "E7"].includes(st.code)) body += h1;
      else if (st.code === "F2") body += n2 + h1;
      else if (st.code === "F3") body += h1 + h2;
      else if (st.code === "F4") body += h1 + n2;
      else if (["F5", "F6", "E9"].includes(st.code)) body += n2;
      else if (st.code === "FB") body += "01" + h1;
      else if (st.code === "B0" || st.code === "B1") { const hx = asciiToHex(st.str1 || ""); body += String(hx.length / 2).padStart(4, "0") + hx; }
      else if (st.code === "BA") { const s1 = asciiToHex(st.str1 || ""), s2 = asciiToHex(st.str2 || ""); body += n2 + String(s1.length / 2).padStart(2, "0") + s1 + String(s2.length / 2).padStart(2, "0") + s2; }
      else if (st.code === "E4") body += "02" + h1 + h2;
    }
    return body;
  }

  function parseDfmHexToSteps(rawHex) {
    let hex = String(rawHex || "")
      .replace(/```[a-z]*\s*/gi, "")
      .replace(/```/g, "")
      .replace(/\s+/g, "")
      .toUpperCase();
    // Strip optional DFMADD / 069999999999 header if returned by AI
    hex = hex.replace(/^DFMADD/i, "").replace(/^069999999999/, "");
    const steps = [];
    let i = 0;
    const take = (len) => {
      if (i + len > hex.length) throw new Error("Unexpected end of hex command");
      const s = hex.slice(i, i + len);
      i += len;
      return s;
    };
    const known = new Set(window.VOI_PARAMS.dfmCommands.map((c) => c.code));

    while (i + 2 <= hex.length) {
      const code = take(2);
      if (!known.has(code)) break;

      if (["F1", "F8", "F9", "E6", "E7"].includes(code)) {
        steps.push({ code, hex1: take(2) });
      } else if (code === "F2") {
        steps.push({ code, num: parseInt(take(2), 10) || 0, hex1: take(2) });
      } else if (code === "F3") {
        steps.push({ code, hex1: take(2), hex2: take(2) });
      } else if (code === "F4") {
        steps.push({ code, hex1: take(2), num: parseInt(take(2), 10) || 0 });
      } else if (["F5", "F6", "E9"].includes(code)) {
        steps.push({ code, num: parseInt(take(2), 10) || 0 });
      } else if (["F7", "EA", "B3", "B4"].includes(code)) {
        steps.push({ code });
      } else if (code === "FB") {
        const cnt = parseInt(take(2), 10) || 1;
        for (let k = 0; k < cnt; k++) steps.push({ code: "FB", hex1: take(2) });
      } else if (code === "B0" || code === "B1") {
        const len = parseInt(take(4), 10) || 0;
        steps.push({ code, str1: hexToAscii(take(len * 2)) });
      } else if (code === "BA") {
        const num = parseInt(take(2), 10) || 0;
        const fLen = parseInt(take(2), 10) || 0;
        const str1 = hexToAscii(take(fLen * 2));
        const rLen = parseInt(take(2), 10) || 0;
        const str2 = rLen > 0 ? hexToAscii(take(rLen * 2)) : "";
        steps.push({ code, num, str1, str2 });
      } else if (code === "E4") {
        const total = parseInt(take(2), 10) || 2;
        const pairs = Math.max(1, Math.floor(total / 2));
        for (let p = 0; p < pairs; p++) {
          steps.push({ code: "E4", hex1: take(2), hex2: take(2) });
        }
      }
    }
    return steps;
  }

  async function checkAiAvailability(showToast = false) {
    state.dfmAiStatus = "checking";
    if (state.page === "formatting") renderPage();

    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 3500) : null;
    try {
      await fetch(AI_PROXY_URL, {
        method: "HEAD",
        mode: "no-cors",
        cache: "no-store",
        signal: ctrl ? ctrl.signal : undefined,
      });
      state.dfmAiStatus = "online";
      if (showToast) toast("AI Data Formatter is online", "ok");
    } catch (_) {
      state.dfmAiStatus = "offline";
      if (showToast) toast("AI Data Formatter unreachable (no internet)", "info");
    } finally {
      if (timer) clearTimeout(timer);
      if (state.page === "formatting") renderPage();
    }
  }

  function extractAiJson(rawText) {
    const cleaned = String(rawText || "")
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();
    const parseObj = (obj) => {
      if (!obj || typeof obj !== "object") return null;
      if (obj.valid === false) {
        return {
          valid: false,
          command: "",
          expected_output: null,
          error: typeof obj.error === "string" && obj.error.trim()
            ? obj.error.trim()
            : (typeof obj.reasoning === "string" && obj.reasoning.trim()
              ? obj.reasoning.trim()
              : "Request is not a valid VOI barcode data formatting instruction."),
          reasoning: typeof obj.reasoning === "string" ? obj.reasoning.trim() : "",
        };
      }
      if (typeof obj.command === "string") {
        return {
          valid: true,
          command: obj.command.trim(),
          expected_output: typeof obj.expected_output === "string" ? obj.expected_output : null,
          error: "",
          reasoning: typeof obj.reasoning === "string" ? obj.reasoning.trim() : "",
        };
      }
      return null;
    };
    try {
      const parsed = parseObj(JSON.parse(cleaned));
      if (parsed) return parsed;
    } catch (_) {}
    // Fallback: try extracting first JSON object substring
    const m = cleaned.match(/\{[\s\S]*\}/);
    if (m) {
      try {
        const parsed = parseObj(JSON.parse(m[0]));
        if (parsed) return parsed;
      } catch (_) {}
    }
    return { valid: true, command: cleaned, expected_output: null, error: "", reasoning: "" };
  }

  function describeDfmSteps(steps) {
    return steps.map((st, idx) => {
      const parts = Object.entries(st).filter(([k]) => k !== "code").map(([k, v]) => `${k}=${v}`);
      return `#${idx + 1} ${st.code}${parts.length ? `(${parts.join(", ")})` : ""}`;
    }).join(" -> ");
  }

  async function generateDfmWithAi() {
    if (state.dfmAiStatus !== "online") {
      toast("AI Assistant is offline (no internet connection)", "err");
      return;
    }
    const promptText = (state.dfmAiPrompt || "").trim();
    const humanExpected = state.dfmExpectedOutput || "";
    const hasHumanExpected = humanExpected.length > 0;
    if (!promptText && !hasHumanExpected) {
      toast("Enter a formatting rule or an Expected Output first", "info");
      return;
    }

    const MAX_ATTEMPTS = 10;
    const testInput = state.dfmTestInput || "";
    state.dfmAiBusy = true;
    state.dfmAiResult = "Consulting AI...";
    state.dfmAiVerify = {
      status: "testing",
      attempt: 1,
      maxAttempts: MAX_ATTEMPTS,
      expected: hasHumanExpected ? humanExpected : "",
      actual: "",
      note: "Generating sequence and running self-test...",
    };
    renderPage();

    try {
      if (!state.dfmManualCache) {
        const manualRes = await fetch(AI_MANUAL_URL);
        if (!manualRes.ok) throw new Error(`Failed loading cheatsheet (HTTP ${manualRes.status})`);
        state.dfmManualCache = await manualRes.text();
      }

      const systemText =
        "You are an expert programming assistant for Pepperl+Fuchs VOI1x00 industrial barcode scanners.\n" +
        "Here is the strict Data Formatting syntax cheat sheet extracted from the device manual:\n\n" +
        state.dfmManualCache +
        "\n\nIMPORTANT GUARDRAIL & SIMULATOR RULES (your output will be automatically parsed and tested in our simulator):\n" +
        "1. Return ONLY a valid JSON object with keys: {\"valid\": true|false, \"command\": \"...\", \"expected_output\": \"...\", \"error\": \"...\", \"reasoning\": \"...\"}.\n" +
        "2. GUARDRAIL: If the user's request is NOT a barcode/string data formatting instruction (e.g. general chat, weather, trivia, gibberish, or an operation impossible with the VOI DFM commands above such as case conversion, sorting, hashing, or math), you MUST return {\"valid\": false, \"command\": \"\", \"expected_output\": \"\", \"error\": \"<brief explanation>\"}. NEVER invent a no-op F100 pass-through command for unrelated or impossible requests. (If the user left the rule blank and provided a Required Expected Output example, treat it as valid and infer the DFM sequence.)\n" +
        "3. When valid is true, \"command\" must be the exact DFM hex command string (e.g. \"069999999999F20300F40001\" or just the step hex like \"F20300F40001\").\n" +
        "4. \"expected_output\" must be the EXACT output string produced when your rule is applied to the provided Simulator Test Input.\n" +
        "5. Control / non-printable characters (ASCII < 0x20 or > 0x7E) are represented in expected_output as uppercase %XX hex (e.g. NUL=%00, CR=%0D, LF=%0A, TAB=%09).\n" +
        "6. Note: In F1 xx, F2 nn xx, and F3 xx yy, a trailing hex byte of 00 means NO character is appended. To actually output a NUL (%00) character, use F4 00 01.\n" +
        "7. B3 outputs \"[Symbology]\" and B4 outputs the decimal character length of the input.";

      const initialPrompt = hasHumanExpected
        ? (promptText
            ? `User Formatting Rule: ${promptText}\n`
            : `User Formatting Rule: (Not specified — infer the general VOI Data Formatting sequence that transforms the Simulator Test Input into the Required Expected Output.)\n`) +
          `Simulator Test Input: ${JSON.stringify(testInput)}\n` +
          `Required Expected Output (ground truth from user — MUST match exactly): ${JSON.stringify(humanExpected)}\n\n` +
          `Generate the DFM command that produces this exact Required Expected Output for the Simulator Test Input.`
        : `User Formatting Rule: ${promptText}\n` +
          `Simulator Test Input: ${JSON.stringify(testInput)}\n\n` +
          `Generate the DFM command and the exact expected_output for this Simulator Test Input.`;

      const contents = [
        {
          role: "user",
          parts: [{ text: initialPrompt }],
        },
      ];

      let lastValidSteps = null;
      let lastCommand = "";
      let lastExpected = hasHumanExpected ? humanExpected : "";
      let lastActual = "";
      let lastParseErr = "";
      let passed = false;

      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        state.dfmAiResult = attempt === 1
          ? `Generating & self-testing (1/${MAX_ATTEMPTS})...`
          : `Retrying another approach (${attempt}/${MAX_ATTEMPTS})...`;
        state.dfmAiVerify = {
          status: "testing",
          attempt,
          maxAttempts: MAX_ATTEMPTS,
          expected: lastExpected,
          actual: lastActual,
          note: attempt === 1
            ? `Generating & self-testing (attempt 1/${MAX_ATTEMPTS})...`
            : `Self-test mismatch — trying a different approach (attempt ${attempt}/${MAX_ATTEMPTS})...`,
        };
        renderPage();

        const res = await fetch(AI_PROXY_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            system_instruction: { parts: [{ text: systemText }] },
            contents,
            generationConfig: {
              temperature: attempt === 1 ? 0.0 : 0.2,
              responseMimeType: "application/json",
            },
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);

        const rawText = (data?.candidates?.[0]?.content?.parts?.[0]?.text || "").trim();
        if (!rawText) throw new Error("AI returned an empty response");

        const parsedAi = extractAiJson(rawText);
        if (!parsedAi.valid) {
          state.dfmSteps = [];
          state.dfmAiResult = "";
          state.dfmAiVerify = {
            status: "error",
            attempt,
            maxAttempts: MAX_ATTEMPTS,
            expected: "",
            actual: "",
            note: parsedAi.error,
          };
          toast(parsedAi.error, "err");
          return;
        }
        lastCommand = parsedAi.command;
        const targetExpected = hasHumanExpected ? humanExpected : parsedAi.expected_output;
        lastExpected = targetExpected ?? "";
        state.dfmAiResult = lastCommand;

        let parsedSteps = [];
        lastParseErr = "";
        try {
          parsedSteps = parseDfmHexToSteps(lastCommand);
          if (!parsedSteps.length) lastParseErr = "Command could not be parsed into any valid DFM steps.";
        } catch (parseErr) {
          lastParseErr = parseErr.message || "Malformed DFM hex string.";
        }

        if (parsedSteps.length > 0) {
          lastValidSteps = parsedSteps;
          lastActual = simulateDfm(testInput, parsedSteps);
        } else {
          lastActual = "";
        }

        const isMatch = !lastParseErr && parsedSteps.length > 0 && targetExpected !== null && lastActual === targetExpected;
        if (isMatch) {
          state.dfmSteps = parsedSteps;
          const srcLabel = hasHumanExpected ? " (matched your Expected Output)" : "";
          state.dfmAiVerify = {
            status: "passed",
            attempt,
            maxAttempts: MAX_ATTEMPTS,
            expected: targetExpected,
            actual: lastActual,
            note: attempt === 1
              ? `Self-test passed on attempt 1/${MAX_ATTEMPTS}${srcLabel}`
              : `Auto-corrected & passed on attempt ${attempt}/${MAX_ATTEMPTS}${srcLabel}`,
          };
          passed = true;
          toast(
            attempt === 1
              ? `Self-test passed (${parsedSteps.length} step${parsedSteps.length > 1 ? "s" : ""}) — review then click Send Sequence`
              : `AI auto-fixed on attempt ${attempt}/${MAX_ATTEMPTS} and passed self-test`,
            "ok"
          );
          break;
        }

        // If more attempts remain, feed the exact self-test result back to Gemini
        if (attempt < MAX_ATTEMPTS) {
          contents.push({ role: "model", parts: [{ text: rawText }] });
          const diag = lastParseErr
            ? `SELF-TEST FAILED (Parse Error): ${lastParseErr}`
            : `SELF-TEST FAILED (Output Mismatch):\n` +
              `- Simulator Test Input: ${JSON.stringify(testInput)}\n` +
              `- Parsed Steps: ${describeDfmSteps(parsedSteps)}\n` +
              `- Expected Output${hasHumanExpected ? " (FIXED BY USER — DO NOT CHANGE)" : ""}: ${JSON.stringify(targetExpected)}\n` +
              `- Actual Simulated Output: ${JSON.stringify(lastActual)}`;
          contents.push({
            role: "user",
            parts: [{
              text:
                `${diag}\n\n` +
                `Please diagnose why the actual simulated output did not match the expected output ` +
                (hasHumanExpected
                  ? `(check cursor position, opcode parameters, hex ASCII values, or F1/F2/F3 trailing 00 vs F4 00 01 — note the Expected Output is fixed by the user and must be matched exactly) `
                  : `(check cursor position, opcode parameters, hex ASCII values, F1/F2/F3 trailing 00 vs F4 00 01, or whether expected_output itself was miscalculated) `) +
                `and try a different sequence/approach. Return ONLY the corrected JSON object.`,
            }],
          });
        }
      }

      if (!passed) {
        if (lastValidSteps && lastValidSteps.length > 0) {
          state.dfmSteps = lastValidSteps;
        }
        state.dfmAiVerify = {
          status: "mismatch",
          attempt: MAX_ATTEMPTS,
          maxAttempts: MAX_ATTEMPTS,
          expected: lastExpected,
          actual: lastActual,
          note: lastParseErr
            ? `Self-test failed after ${MAX_ATTEMPTS} attempts (${lastParseErr})`
            : `Self-test still mismatched after ${MAX_ATTEMPTS} attempts — please review steps before sending`,
        };
        toast(`AI self-test still mismatched after ${MAX_ATTEMPTS} attempts — review simulation before sending`, "err");
      }
    } catch (err) {
      state.dfmAiResult = `Error: ${err.message}`;
      state.dfmAiVerify = {
        status: "error",
        attempt: 0,
        maxAttempts: MAX_ATTEMPTS,
        expected: "",
        actual: "",
        note: err.message,
      };
      toast(`AI Assistant error: ${err.message}`, "err");
    } finally {
      state.dfmAiBusy = false;
      renderPage();
    }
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
    const hexBody = buildDfmPayload(state.dfmSteps, false);
    const aiOnline = state.dfmAiStatus === "online";
    const aiChecking = state.dfmAiStatus === "checking";
    const aiBadge = aiOnline
      ? `<span class="pill pill-ok">Online</span>`
      : (aiChecking
        ? `<span class="pill pill-neutral">Checking...</span>`
        : `<span class="pill pill-warn">Offline &mdash; No Internet</span>`);

    const v = state.dfmAiVerify;
    let aiVerifyHtml = "";
    if (v) {
      if (v.status === "testing") {
        aiVerifyHtml = `<div class="ai-verify ai-verify-testing"><strong>Self-Testing:</strong> ${esc(v.note)}</div>`;
      } else if (v.status === "passed") {
        aiVerifyHtml = `<div class="ai-verify ai-verify-ok"><strong>&#10003; ${esc(v.note)}</strong><span>Output: <code>${esc(v.actual)}</code></span></div>`;
      } else if (v.status === "mismatch") {
        aiVerifyHtml = `<div class="ai-verify ai-verify-warn"><strong>&#9888; ${esc(v.note)}</strong>${v.expected !== "" || v.actual !== "" ? `<span>Expected: <code>${esc(v.expected)}</code> &middot; Simulated: <code>${esc(v.actual)}</code></span>` : ""}</div>`;
      } else if (v.status === "error") {
        aiVerifyHtml = `<div class="ai-verify ai-verify-warn"><strong>&#9888; Error:</strong> ${esc(v.note)}</div>`;
      }
    }

    return `
      <div class="page-header">
        <div><h1>Data Formatting</h1><p>Data Format Sequence Builder, Prefix, Suffix, and AIM ID</p></div>
        <div class="page-actions">
          <button class="btn btn-secondary" id="btn-ascii-ref">ASCII Table</button>
          <button class="btn btn-secondary controller-only" id="btn-sync-fmt" ${dis}>Sync from Device</button>
        </div>
      </div>
      <div class="card">
        <div class="card-title"><span>Data Format Sequence (<code>DFM</code>)</span><label class="switch"><input type="checkbox" id="dfm-ena" ${dfmEna?"checked":""} ${dis} /><span class="slider"></span></label></div>

        <div class="ai-box ${aiOnline ? "" : "ai-offline"}">
          <div class="ai-box-header">
            <span class="ai-box-title">&#10024; AI Data Formatting Assistant</span>
            <div style="display:flex;align-items:center;gap:6px;">
              ${aiBadge}
              ${!aiOnline ? `<button class="btn btn-secondary btn-sm" id="dfm-ai-recheck" ${aiChecking ? "disabled" : ""}>Recheck</button>` : ""}
            </div>
          </div>
          <div class="ai-row">
            <textarea id="dfm-ai-prompt" ${!aiOnline ? "disabled" : ""} placeholder="${aiOnline ? "e.g., Send the first 3 characters and follow it with a NUL character" : "AI Assistant unavailable — no internet connection to voi-formatter.wsaiho.com"}">${esc(state.dfmAiPrompt)}</textarea>
            <div class="ai-side">
              <button class="btn btn-primary" id="dfm-ai-btn" ${(!aiOnline || state.dfmAiBusy) ? "disabled" : ""}>${state.dfmAiBusy ? `Testing (${v?.attempt || 1}/${v?.maxAttempts || 10})...` : "AI Generate"}</button>
              <input type="text" id="dfm-ai-result" value="${esc(state.dfmAiResult)}" readonly placeholder="AI command output..." style="font-family:monospace;font-size:12px;" />
            </div>
          </div>
          ${aiVerifyHtml}
        </div>

        <div class="grid-3" style="margin-bottom:12px;padding-bottom:12px;border-bottom:1px solid var(--border);">
          <div class="field">
            <label>Simulator Test Input</label>
            <input type="text" id="dfm-test-in" value="${esc(state.dfmTestInput)}" />
          </div>
          <div class="field">
            <label>Expected Output <span class="muted">(optional)</span></label>
            <input type="text" id="dfm-expected-out" value="${esc(state.dfmExpectedOutput)}" placeholder="Leave blank for AI auto-check" />
          </div>
          <div class="field">
            <label>Simulated Output <span id="dfm-sim-status" class="sim-status"></span></label>
            <input type="text" id="dfm-test-out" value="${esc(simulateDfm(state.dfmTestInput, state.dfmSteps))}" readonly />
          </div>
        </div>

        <div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px;">
          <select id="dfm-add-select" style="flex:1;min-width:220px;">${cmdOptions}</select>
          <div class="dfm-btn-group">
            <button class="btn btn-secondary" id="dfm-add-btn">+ Step</button>
            <button class="btn btn-primary controller-only" id="dfm-send-btn" ${dis}>Send Steps</button>
            <button class="btn btn-secondary controller-only" id="dfm-clear-btn" ${dis}>Clear Device</button>
          </div>
        </div>
        ${stepHtml || '<p class="muted small">No formatting steps added yet. Use the AI Assistant above or click + Step.</p>'}
        ${hexBody ? `<div class="dfm-hex-bar" id="dfm-hex-bar"><strong>Generated DFM Hex:</strong> <code>069999999999${esc(hexBody)}</code></div>` : ""}
      </div>
      <div class="grid-2">
        <div class="card">
          <div class="card-title"><span>Custom Prefix (<code>CPR</code>)</span></div>
          <div class="switch-row"><span>Enable Prefix</span><label class="switch"><input type="checkbox" id="cpr-ena" ${cprEna?"checked":""} ${dis} /><span class="slider"></span></label></div>
          <div class="field"><label>Prefix (ASCII or %XX hex)</label><input type="text" id="cpr-set" value="${esc(cprSet)}" placeholder="e.g. %02" ${dis} /></div>
        </div>
        <div class="card">
          <div class="card-title"><span>Custom Suffix (<code>CSU</code>) & AIM ID (<code>AID</code>)</span></div>
          <div class="switch-row"><span>Enable Suffix</span><label class="switch"><input type="checkbox" id="csu-ena" ${csuEna?"checked":""} ${dis} /><span class="slider"></span></label></div>
          <div class="field"><label>Suffix (ASCII or %XX hex)</label><input type="text" id="csu-set" value="${esc(csuSet)}" placeholder="e.g. %0D%0A" ${dis} /></div>
          <div class="switch-row" style="margin-top:8px;"><span>Transmit AIM ID (<code>AIDENA</code>)</span><label class="switch"><input type="checkbox" id="aid-ena" ${aidEna?"checked":""} ${dis} /><span class="slider"></span></label></div>
        </div>
      </div>
    `;
  }

  function bindFormatting() {
    const updateSimOutput = () => {
      const sim = simulateDfm(state.dfmTestInput, state.dfmSteps);
      const outEl = $("dfm-test-out");
      const statusEl = $("dfm-sim-status");
      if (outEl) {
        outEl.value = sim;
        outEl.classList.remove("sim-match", "sim-mismatch");
        if (state.dfmExpectedOutput.length > 0) {
          const ok = sim === state.dfmExpectedOutput;
          outEl.classList.add(ok ? "sim-match" : "sim-mismatch");
          if (statusEl) {
            statusEl.textContent = ok ? "✓ Match" : "✗ Mismatch";
            statusEl.className = `sim-status ${ok ? "sim-status-ok" : "sim-status-warn"}`;
          }
        } else if (statusEl) {
          statusEl.textContent = "";
          statusEl.className = "sim-status";
        }
      }
    };
    updateSimOutput();

    $("btn-ascii-ref").onclick = () => $("ascii-modal").classList.remove("hidden");
    $("btn-sync-fmt").onclick = () => syncGroup("formatting");
    $("dfm-ai-prompt").oninput = (e) => { state.dfmAiPrompt = e.target.value; };
    $("dfm-ai-btn").onclick = generateDfmWithAi;
    const recheckBtn = $("dfm-ai-recheck");
    if (recheckBtn) recheckBtn.onclick = () => checkAiAvailability(true);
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
    document.querySelectorAll(".dfm-input").forEach((el) => {
      el.oninput = () => {
        state.dfmSteps[parseInt(el.dataset.idx, 10)][el.dataset.key] = el.value;
        updateSimOutput();
        const bar = $("dfm-hex-bar");
        if (bar) bar.innerHTML = `<strong>Generated DFM Hex:</strong> <code>${esc(buildDfmPayload(state.dfmSteps, true))}</code>`;
      };
    });
    document.querySelectorAll(".dfm-rm").forEach((b) => { b.onclick = () => { state.dfmSteps.splice(parseInt(b.dataset.idx, 10), 1); renderPage(); }; });
    document.querySelectorAll(".dfm-up").forEach((b) => { b.onclick = () => { const i = parseInt(b.dataset.idx, 10); if (i > 0) { [state.dfmSteps[i - 1], state.dfmSteps[i]] = [state.dfmSteps[i], state.dfmSteps[i - 1]]; renderPage(); } }; });
    document.querySelectorAll(".dfm-dn").forEach((b) => { b.onclick = () => { const i = parseInt(b.dataset.idx, 10); if (i < state.dfmSteps.length - 1) { [state.dfmSteps[i + 1], state.dfmSteps[i]] = [state.dfmSteps[i], state.dfmSteps[i + 1]]; renderPage(); } }; });
    $("dfm-test-in").oninput = (e) => { state.dfmTestInput = e.target.value; updateSimOutput(); };
    $("dfm-expected-out").oninput = (e) => { state.dfmExpectedOutput = e.target.value; updateSimOutput(); };
    $("dfm-send-btn").onclick = async () => {
      const payload = buildDfmPayload(state.dfmSteps, true);
      if (!payload) return toast("Add at least one formatting step first", "err");
      await sendCmd("DFMCLR0"); await sendCmd(`DFMADD${payload}`); await sendCmd("DFMENA1,USE0");
      setValLocal("DFM", "ENA", "1"); renderPage();
    };
    $("dfm-clear-btn").onclick = async () => {
      state.dfmSteps = []; state.dfmAiResult = "";
      await sendCmd("DFMCLR0"); await sendCmd("DFMENA0"); setValLocal("DFM", "ENA", "0"); renderPage();
    };
  }

  // 8. MATCH CODE
  let mcCatchInFlight = false;
  async function handleMatchCodeCatchScan(scan) {
    if (mcCatchInFlight) return;
    mcCatchInFlight = true;
    const prevMct = getVal("NRE", "MCT", "0");
    try {
      const res = await activeTransport().queryParameter(state.port, "NRE", "current", "current", 2.5);
      if (res.ok && res.attributes && typeof res.attributes.MCS === "string" && res.attributes.MCS.length > 0) {
        state.values.NRE = { ...(state.values.NRE || {}), ...res.attributes, MCT: prevMct };
      } else {
        setValLocal("NRE", "MCS", asciiToHex(scan?.data || ""));
        setValLocal("NRE", "MCT", prevMct);
      }
      setValLocal("NR1", "SMB", "0");
      const caughtText = hexToAscii(getVal("NRE", "MCS", ""));
      toast(`Match code caught: ${caughtText || "(empty)"}`, "ok");
    } catch (_) {
      setValLocal("NRE", "MCS", asciiToHex(scan?.data || ""));
      setValLocal("NRE", "MCT", prevMct);
      setValLocal("NR1", "SMB", "0");
    } finally {
      mcCatchInFlight = false;
      if (state.page === "matchcode") renderPage();
    }
  }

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
        ${catchOn
          ? `<div class="alert alert-info" style="margin:10px 0 0;"><strong>Waiting for barcode scan...</strong> Scan a barcode now to capture it as the new Reference String (<code>NREMCS</code>). <code>NR1SMB</code> will automatically switch back off once captured.</div>`
          : `<div class="grid-2" style="margin-top:10px;">
              <div class="field"><label>Reference String (<code>NREMCS</code>)</label><input type="text" id="mc-mcs" value="${esc(mcs)}" ${dis} /></div>
              <div class="field"><label>Comparison Mode (<code>NREMCT</code>)</label><div class="seg-group">${[["0","Prefix"],["2","Content"],["1","Suffix"],["3","Equals"]].map(([v,l]) => `<button class="seg-btn ${mct===v?"active":""}" data-mct="${v}" ${dis}>${l}</button>`).join("")}</div></div>
            </div>`}
      </div>
      <div class="grid-2">
        <div class="card">
          <div class="card-title">Output Signal Activation</div>
          <div class="field" style="margin-bottom:12px;"><label>Good Signal (<code>GRSENA</code>)</label><div class="seg-group"><button class="seg-btn ${grs==="0"?"active":""}" data-grs="0" ${dis}>Off</button><button class="seg-btn ${grs==="1"?"active":""}" data-grs="1" ${dis}>On</button></div></div>
          <div class="field"><label>Bad / Match-NoMatch Signal</label><div class="seg-group"><button class="seg-btn ${badMode==="0"?"active":""}" data-bmode="0" ${dis}>Off</button><button class="seg-btn ${badMode==="1"?"active":""}" data-bmode="1" ${dis}>Bad</button><button class="seg-btn ${badMode==="2"?"active":""}" data-bmode="2" ${dis}>Match / No-Match</button></div></div>
        </div>
        <div class="card">
          <div class="card-title"><span>Output Strings (<code>NRE</code>)</span></div>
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
    $("mc-catch").onchange = async (e) => {
      const v = e.target.checked ? "1" : "0";
      setValLocal("NR1", "SMB", v);
      renderPage();
      await sendCmd(`NR1SMB${v}`);
    };
    const sendNre = () => {
      const mcsEl = $("mc-mcs");
      const mcs = mcsEl ? asciiToHex(mcsEl.value) : getVal("NRE", "MCS", "");
      const mct = getVal("NRE", "MCT", "0");
      const gss = asciiToHex($("mc-gss").value), bss = asciiToHex($("mc-bss").value);
      const mss = asciiToHex($("mc-mss").value), nss = asciiToHex($("mc-nss").value);
      setValLocal("NRE", "MCS", mcs); setValLocal("NRE", "GSS", gss); setValLocal("NRE", "BSS", bss); setValLocal("NRE", "MSS", mss); setValLocal("NRE", "NSS", nss);
      sendCmd(`NREMCS${mcs},MCT${mct},MSE1,GSS${gss},BSS${bss},MSS${mss},NSS${nss}`);
    };
    ["mc-mcs", "mc-gss", "mc-bss", "mc-mss", "mc-nss"].forEach((id) => {
      const el = $(id);
      if (el) el.onchange = sendNre;
    });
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
        <div class="card-title">
          <span>RS-232 Communication Settings</span>
          ${activeMode === "serial"
            ? `<span class="pill pill-ok">Direct Serial (${esc(state.status?.serialSummary || "COM / tty")})</span>`
            : `<span class="pill pill-warn">Locked in MQTT Mode</span>`}
        </div>
        <div class="alert alert-info" style="margin-bottom:0;">
          ${activeMode === "serial"
            ? `Direct Web Serial mode is active. Serial framing is auto-detected on connect, and <code>232*</code> commands are unlocked in the Command Line.`
            : `RS-232 baud/parity settings are locked so remote users cannot break the <strong>115200 8N1</strong> link with <code>ICDM-RX/TCP</code>.`}
        </div>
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
      if (!confirm("Restore saved custom defaults?")) return;
      const res = await activeTransport().loadCustomDefaults(state.port);
      toast(res.ok ? "Custom defaults restored" : (res.error || "Restore failed"), res.ok ? "ok" : "err");
    };
    $("act-factory").onclick = async () => {
      if (!confirm("Restore FACTORY defaults?")) return;
      const res = await activeTransport().restoreFactoryDefaults(state.port);
      toast(res.ok ? "Factory defaults restored" : (res.error || "Factory reset failed"), res.ok ? "ok" : "err");
    };
  }

  // 11. COMMAND LINE
  function renderCli() {
    const dis = roAttr();
    const logLines = state.logs.map(formatLogLine).join("");
    return `
      <div class="page-header"><div><h1>Command Line & Traffic</h1><p>Send VOI framed commands or raw ASCII payloads</p></div></div>
      <div class="card">
        <form id="cli-form" style="display:flex;flex-wrap:wrap;gap:8px;">
          <input type="text" id="cli-input" style="flex:1;min-width:200px;font-family:monospace;" placeholder="e.g. QRYSYS, 128*, SCNMOD0" ${dis} />
          <select id="cli-kind" style="width:auto;" ${dis}><option value="framed">VOI Framed (#...;ETX)</option><option value="raw">Raw ASCII (e.g. *T)</option></select>
          <button type="submit" class="btn btn-primary controller-only" ${dis}>Send</button>
        </form>
        <div style="margin-top:10px;display:flex;flex-wrap:wrap;gap:6px;">
          ${["QRYSYS", "128*", "QRC*", "SCN*", "SCNTRG1", "SCNMOD0", "SCNTCE1", "SCNTCT2A54", "SCNTCP2A50"].map((c) => `<button class="btn btn-secondary btn-sm cli-preset" data-cmd="${c}">${c}</button>`).join("")}
        </div>
        <div style="margin-top:10px;padding-top:10px;border-top:1px solid var(--border);display:flex;flex-wrap:wrap;align-items:center;gap:10px;font-size:12.5px;">
          <strong>TX Pacing:</strong>
          <label style="display:flex;align-items:center;gap:5px;">
            <span class="muted">Chunk (bytes)</span>
            <input type="number" id="cli-tx-chunk" min="0" max="512" step="1" value="${txPacing.chunkSize}" style="width:74px;padding:4px 7px;" />
          </label>
          <label style="display:flex;align-items:center;gap:5px;">
            <span class="muted">Delay (ms)</span>
            <input type="number" id="cli-tx-delay" min="0" max="500" step="1" value="${txPacing.delayMs}" style="width:74px;padding:4px 7px;" />
          </label>
          <span class="muted small">Applies to all Serial &amp; MQTT commands (0 = off; prevents 64B UART FIFO overrun)</span>
        </div>
        <div id="cli-response" class="card" style="margin-top:12px;margin-bottom:0;background:var(--surface-alt);font-family:monospace;font-size:12.5px;display:flex;align-items:flex-start;justify-content:space-between;gap:12px;">
          <div id="cli-response-text" style="flex:1;min-width:0;white-space:pre-wrap;word-break:break-all;">Ready.</div>
          <div style="display:flex;flex-direction:column;align-items:flex-end;flex-shrink:0;text-align:right;max-width:240px;">
            <span id="cli-response-sts" class="pill pill-neutral" style="display:none;"></span>
            <div id="cli-response-detail" style="display:none;margin-top:4px;font-family:inherit;font-size:11.5px;color:var(--muted);"></div>
          </div>
        </div>
      </div>
      <div class="card">
        <div class="card-title">
          <span>Live Traffic Log</span>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-cli-clear-log">Clear Log</button>
        </div>
        <div id="cli-terminal" class="terminal">${logLines || '<div class="muted">No traffic yet...</div>'}</div>
      </div>
    `;
  }

  function formatLogLine(e) {
    const cls = e.direction === "tx" ? "log-tx" : (e.direction === "err" ? "log-err" : "log-rx");
    return `<div class="log-line ${cls}">[${esc(e.ts)}] ${e.direction.toUpperCase()} (${esc(e.topic)}): ${esc(e.preview)}</div>`;
  }

  function appendCliLog(entry) {
    const term = $("cli-terminal");
    if (!term) return;
    if (term.querySelector(".muted")) term.innerHTML = "";
    term.insertAdjacentHTML("beforeend", formatLogLine(entry));
    term.scrollTop = term.scrollHeight;
  }

  function bindCli() {
    const setCliStatus = (label, pillClass, detailText = "") => {
      const stsEl = $("cli-response-sts");
      const detailEl = $("cli-response-detail");
      if (stsEl) {
        if (!label) {
          stsEl.style.display = "none";
          stsEl.textContent = "";
        } else {
          stsEl.style.display = "inline-block";
          stsEl.className = `pill ${pillClass}`;
          stsEl.textContent = label;
          stsEl.title = detailText;
        }
      }
      if (detailEl) {
        if (detailText) {
          detailEl.style.display = "block";
          detailEl.textContent = detailText;
        } else {
          detailEl.style.display = "none";
          detailEl.textContent = "";
        }
      }
    };

    const onPacingChange = () => {
      applyTxPacing({
        chunkSize: $("cli-tx-chunk").value,
        delayMs: $("cli-tx-delay").value,
      });
      $("cli-tx-chunk").value = txPacing.chunkSize;
      $("cli-tx-delay").value = txPacing.delayMs;
      toast(
        txPacing.chunkSize > 0
          ? `TX pacing updated: ${txPacing.chunkSize}B chunks / ${txPacing.delayMs}ms delay`
          : "TX chunking disabled",
        "info"
      );
    };
    $("cli-tx-chunk").onchange = onPacingChange;
    $("cli-tx-delay").onchange = onPacingChange;

    $("cli-form").onsubmit = async (e) => {
      e.preventDefault();
      const cmd = $("cli-input").value.trim();
      if (!cmd) return;
      $("cli-response-text").textContent = "Sending...";
      setCliStatus("...", "pill-neutral", "");
      if ($("cli-kind").value === "raw") {
        await triggerRaw(cmd);
        $("cli-response-text").textContent = `Sent raw payload: ${cmd}`;
        setCliStatus("SENT", "pill-info", "");
      } else {
        const res = await sendCmd(cmd, false);
        $("cli-response-text").textContent = res.clean || res.error || (res.ok ? "OK" : `Status: ${res.status}`);
        if (res.status === "ack" || res.status === "ok") {
          setCliStatus(res.statusHex ? `OK (0x${res.statusHex})` : "OK", "pill-ok", "");
        } else if (res.status === "nak") {
          setCliStatus(`NAK (0x${res.statusHex || "15"})`, "pill-err", "Command OK but wrong parameter");
        } else if (res.status === "enq" || res.status === "unsupported") {
          setCliStatus(`ENQ (0x${res.statusHex || "05"})`, "pill-warn", "Wrong command");
        } else {
          setCliStatus((res.status || "ERROR").toUpperCase(), "pill-err", res.error || "");
        }
      }
    };
    document.querySelectorAll(".cli-preset").forEach((b) => { b.onclick = () => { $("cli-input").value = b.dataset.cmd; $("cli-kind").value = "framed"; }; });
    $("btn-cli-clear-log").onclick = () => {
      state.logs = [];
      const term = $("cli-terminal");
      if (term) term.innerHTML = '<div class="muted">No traffic yet...</div>';
    };
    const term = $("cli-terminal"); if (term) term.scrollTop = term.scrollHeight;
  }

  // 12. PRODUCT INFO
  function renderProduct() {
    const dis = roAttr();
    const info = (state.status?.deviceInfoByPort || {})[state.port] || {};
    const rows = Object.entries(info).filter(([k]) => k !== "raw").map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join("");
    return `
      <div class="page-header">
        <div><h1>Product Information</h1><p>VOI reader details from <code>QRYSYS</code></p></div>
        <div class="page-actions"><button class="btn btn-primary controller-only" id="btn-prod-refresh" ${dis}>Query QRYSYS</button></div>
      </div>
      <div class="card"><div class="table-wrap"><table>${rows || `<tr><td class="muted">${info.raw ? esc(info.raw) : "Click Query QRYSYS to load device details."}</td></tr>`}</table></div></div>
    `;
  }

  function bindProduct() {
    $("btn-prod-refresh").onclick = async () => {
      const res = await activeTransport().queryDeviceInfo(state.port);
      toast(res.ok ? "Product info loaded" : (res.error || "QRYSYS failed"), res.ok ? "ok" : "err");
      renderPage();
    };
  }

  // ---------------- Connect Modal & Navigation ----------------
  function setConnectTab(tab) {
    const isSerial = tab === "serial";
    $("conn-tab-mqtt").classList.toggle("active", !isSerial);
    $("conn-tab-serial").classList.toggle("active", isSerial);
    $("conn-panel-mqtt").classList.toggle("hidden", isSerial);
    $("conn-panel-serial").classList.toggle("hidden", !isSerial);

    if (isSerial) {
      const supported = window.VoiSerialClient && window.VoiSerialClient.isSupported();
      $("serial-unsupported-banner").classList.toggle("hidden", supported);
      $("btn-serial-autodetect").disabled = !supported;
      $("btn-serial-manual").disabled = !supported;
      const savedSerial = window.VoiSerialHelpers?.loadSavedSerialConfig();
      if (savedSerial) {
        $("serial-baud").value = String(savedSerial.baudRate);
        $("serial-stopbits").value = String(savedSerial.stopBits);
      }
    }
  }

  function openConnectModal() {
    const saved = loadSavedConfig();
    $("conn-host").value = saved.host || "";
    $("conn-port").value = saved.port || 8084;
    $("conn-path").value = saved.path || "/mqtt";
    $("conn-tls").checked = saved.useTls !== false;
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
    $("serial-error").classList.add("hidden");
    $("serial-probe-status").classList.add("hidden");
    setConnectTab(activeMode);
    $("connect-modal").classList.remove("hidden");
  }

  function closeDrawer() {
    $("sidebar").classList.remove("open");
    $("drawer-backdrop").classList.add("hidden");
  }

  function refreshCurrentPage() {
    if (!isController()) return;
    const token = ++navToken;
    const page = state.page;
    const autoMap = {
      trigger: "trigger",
      performance: "performance",
      roi: "roi",
      formatting: "formatting",
      matchcode: "matchcode",
      system: "system",
    };
    if (page === "symbologies") {
      syncGroup(state.symTab, true, token);
    } else if (autoMap[page]) {
      syncGroup(autoMap[page], true, token);
    } else if (page === "product") {
      setPageSyncIndicator(true, "Querying device...");
      activeTransport().queryDeviceInfo(state.port).finally(() => {
        if (token === navToken) {
          setPageSyncIndicator(false);
          renderPage();
        }
      });
    }
  }

  function navigate(page) {
    state.page = page;
    document.querySelectorAll(".nav-item").forEach((b) => b.classList.toggle("active", b.dataset.page === page));
    closeDrawer();
    renderPage();
    refreshCurrentPage();
  }

  document.addEventListener("DOMContentLoaded", () => {
    $("menu-btn").onclick = () => { $("sidebar").classList.add("open"); $("drawer-backdrop").classList.remove("hidden"); };
    $("close-drawer-btn").onclick = closeDrawer;
    $("drawer-backdrop").onclick = closeDrawer;
    document.querySelectorAll(".nav-item").forEach((b) => { b.onclick = () => navigate(b.dataset.page); });

    $("port-select").onchange = (e) => {
      state.port = parseInt(e.target.value, 10) || 1;
      updateChrome();
      renderPage();
      refreshCurrentPage();
    };
    $("btn-quick-trigger").onclick = () => sendCmd("SCNTRG1");
    $("btn-save-nv").onclick = doSaveSettings;
    $("btn-open-connect").onclick = openConnectModal;
    $("close-connect-modal").onclick = () => $("connect-modal").classList.add("hidden");

    // Connect modal tab switching
    $("conn-tab-mqtt").onclick = () => setConnectTab("mqtt");
    $("conn-tab-serial").onclick = () => setConnectTab("serial");

    // Lock banner controls (MQTT mode)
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
          const res = await activeTransport().saveSettingsOnDevice(p);
          if (!res.ok) {
            allOk = false;
            const target = activeMode === "serial" ? "serial device" : `Port ${p}`;
            toast(`Failed to save ${target}: ${res.error || "error"}`, "err");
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

    // MQTT Connect form
    $("connect-form").onsubmit = async (e) => {
      e.preventDefault();
      const useTls = $("conn-tls").checked;
      const cfg = {
        host: $("conn-host").value.trim(),
        port: parseInt($("conn-port").value, 10) || (useTls ? 8084 : 9001),
        path: $("conn-path").value.trim() || "/mqtt",
        useTls,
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
        $("conn-error").textContent = "Please enter the broker hostname or IP.";
        $("conn-error").classList.remove("hidden");
        return;
      }
      if (activeMode === "serial") await serialClient.disconnect(false);
      activeMode = "mqtt";
      saveNonSecretConfig(cfg);
      const scheme = useTls ? "wss" : "ws";
      toast(`Connecting to ${scheme}://${cfg.host}:${cfg.port}${cfg.path}...`, "info");
      mqttClient.connect(cfg);
      checkAiAvailability(false);
    };

    // Direct Serial: Auto-Detect & Connect
    $("btn-serial-autodetect").onclick = async () => {
      $("serial-error").classList.add("hidden");
      const statusBox = $("serial-probe-status");
      const autoBtn = $("btn-serial-autodetect");
      const abortBtn = $("btn-serial-abort");
      try {
        const port = await serialClient.requestPort();
        if (activeMode === "mqtt") mqttClient.disconnect(false);
        activeMode = "serial";
        state.port = 1;

        serialAbortCtrl = new AbortController();
        autoBtn.disabled = true;
        abortBtn.classList.remove("hidden");
        statusBox.classList.remove("hidden");
        statusBox.textContent = "Starting serial auto-detection...";

        const res = await serialClient.autoDetectAndConnect(port, {
          signal: serialAbortCtrl.signal,
          onProgress: ({ baudRate, stopBits, attempt, total }) => {
            statusBox.textContent = `Probing ${baudRate} baud, 8N${stopBits} (${attempt}/${total})...`;
          },
        });

        if (res.ok) {
          toast(`Connected via Serial (${res.baudRate} 8N${res.stopBits})`, "ok");
          checkAiAvailability(false);
        } else if (res.reason === "ABORTED") {
          statusBox.textContent = "Auto-detection canceled.";
        } else {
          $("serial-error").textContent = res.error || "No VOI reader responded during auto-detection.";
          $("serial-error").classList.remove("hidden");
          statusBox.classList.add("hidden");
        }
      } catch (err) {
        if (err && err.name !== "NotFoundError") {
          $("serial-error").textContent = err.message || String(err);
          $("serial-error").classList.remove("hidden");
        }
      } finally {
        serialAbortCtrl = null;
        autoBtn.disabled = false;
        abortBtn.classList.add("hidden");
      }
    };

    $("btn-serial-abort").onclick = () => {
      if (serialAbortCtrl) serialAbortCtrl.abort();
    };

    // Direct Serial: Manual Connect
    $("btn-serial-manual").onclick = async () => {
      $("serial-error").classList.add("hidden");
      const baudRate = parseInt($("serial-baud").value, 10) || 115200;
      const stopBits = parseInt($("serial-stopbits").value, 10) || 1;
      try {
        const port = await serialClient.requestPort();
        if (activeMode === "mqtt") mqttClient.disconnect(false);
        activeMode = "serial";
        state.port = 1;
        await serialClient.connectManual(port, { baudRate, stopBits });
        toast(`Connected via Serial (${baudRate} 8N${stopBits})`, "ok");
        checkAiAvailability(false);
      } catch (err) {
        if (err && err.name !== "NotFoundError") {
          $("serial-error").textContent = err.message || String(err);
          $("serial-error").classList.remove("hidden");
        }
      }
    };

    renderPage();
    openConnectModal();
  });
})();
