/* Browser Web Serial Client (Direct COM / tty — No MQTT)
 * Integrates auto serial configuration detection (baudRate + stopBits probing)
 * and SerialStreamDemux from serialService.js, exposing the same transport API
 * as VoiMqttClient so app.js works identically in MQTT and Direct Serial modes.
 */
(function (global) {
  "use strict";

  const BAUD_RATES = Object.freeze([1200, 2400, 4800, 9600, 14400, 19200, 38400, 57600, 115200]);
  const AUTO_DETECT_BAUD_ORDER = Object.freeze([9600, 115200, 57600, 38400, 19200, 14400, 4800, 2400, 1200]);
  const STOP_BITS_OPTIONS = Object.freeze([1, 2]);
  const LAST_SERIAL_CONFIG_KEY = "voi_last_serial_config_v1";
  const RESPONSE_HEADER = [0x02, 0x01, 0x30, 0x30, 0x30, 0x30]; // \x02\x010000

  function timeStr() {
    const d = new Date();
    return d.toTimeString().slice(0, 8) + "." + String(d.getMilliseconds()).padStart(3, "0");
  }

  function dateStr() {
    return new Date().toISOString().slice(0, 10);
  }

  function stringToBytes(str) {
    const out = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xFF;
    return out;
  }

  function bytesToString(bytes) {
    let out = "";
    for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
    return out;
  }

  function loadSavedSerialConfig() {
    if (typeof localStorage === "undefined") return null;
    try {
      const raw = localStorage.getItem(LAST_SERIAL_CONFIG_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      const baudRate = Number(parsed?.baudRate);
      const stopBits = Number(parsed?.stopBits);
      if (BAUD_RATES.includes(baudRate) && STOP_BITS_OPTIONS.includes(stopBits)) {
        return { baudRate, stopBits };
      }
    } catch (_) {}
    return null;
  }

  function saveSerialConfig({ baudRate, stopBits }) {
    const b = Number(baudRate);
    const s = Number(stopBits);
    if (!BAUD_RATES.includes(b) || !STOP_BITS_OPTIONS.includes(s)) return;
    if (typeof localStorage === "undefined") return;
    try {
      localStorage.setItem(LAST_SERIAL_CONFIG_KEY, JSON.stringify({ baudRate: b, stopBits: s }));
    } catch (_) {}
  }

  function buildProbeCandidates(savedConfig = loadSavedSerialConfig()) {
    const candidates = [];
    const seen = new Set();
    const add = (baudRate, stopBits) => {
      const b = Number(baudRate);
      const s = Number(stopBits);
      if (!BAUD_RATES.includes(b) || !STOP_BITS_OPTIONS.includes(s)) return;
      const key = `${b}:${s}`;
      if (seen.has(key)) return;
      seen.add(key);
      candidates.push({ baudRate: b, stopBits: s });
    };
    if (savedConfig) add(savedConfig.baudRate, savedConfig.stopBits);
    for (const stopBits of [1, 2]) {
      for (const baudRate of AUTO_DETECT_BAUD_ORDER) add(baudRate, stopBits);
    }
    return candidates;
  }

  function sleepAbortable(ms, signal) {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const timer = setTimeout(() => {
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => { clearTimeout(timer); resolve(); };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  class SerialStreamDemux {
    constructor({ onFrame, onBarcodeData, idleFlushMs = 60 } = {}) {
      this._onFrame = onFrame || (() => {});
      this._onBarcodeData = onBarcodeData || (() => {});
      this._idleFlushMs = idleFlushMs;
      this._state = "IDLE";
      this._headerBuf = [];
      this._frameBuf = [];
      this._barcodeBuf = [];
      this._barcodeTimer = null;
      this._rawCapture = null;
    }

    startRawCapture(handler) {
      if (this._barcodeTimer) {
        clearTimeout(this._barcodeTimer);
        this._barcodeTimer = null;
      }
      this._barcodeBuf = [];
      this.abortFrame();
      this._rawCapture = handler;
    }

    stopRawCapture() {
      this._rawCapture = null;
    }

    abortFrame() {
      if (this._state !== "IDLE") {
        this._state = "IDLE";
        this._headerBuf = [];
        this._frameBuf = [];
      }
    }

    push(chunk) {
      if (!chunk || !chunk.length) return;
      if (this._rawCapture) {
        this._rawCapture(chunk);
        return;
      }
      for (let i = 0; i < chunk.length; i++) {
        const byte = chunk[i];

        if (this._state === "FRAME") {
          const prev = this._frameBuf.length > 0 ? this._frameBuf[this._frameBuf.length - 1] : -1;
          this._frameBuf.push(byte);
          if (byte === 0x03 && prev === 0x3B) {
            const completed = new Uint8Array(this._frameBuf);
            this._frameBuf = [];
            this._state = "IDLE";
            this._onFrame(completed);
          }
          continue;
        }

        if (this._state === "HEADER") {
          if (byte === RESPONSE_HEADER[this._headerBuf.length]) {
            this._headerBuf.push(byte);
            if (this._headerBuf.length === RESPONSE_HEADER.length) {
              this._frameBuf = [...this._headerBuf];
              this._headerBuf = [];
              this._state = "FRAME";
            }
          } else {
            const spilled = this._headerBuf;
            this._headerBuf = [];
            this._state = "IDLE";
            for (const sb of spilled) this._appendBarcodeByte(sb);
            if (byte === 0x02) {
              this._flushBarcodeNow();
              this._headerBuf = [byte];
              this._state = "HEADER";
            } else {
              this._appendBarcodeByte(byte);
            }
          }
          continue;
        }

        if (byte === 0x02) {
          this._flushBarcodeNow();
          this._headerBuf = [byte];
          this._state = "HEADER";
        } else {
          this._appendBarcodeByte(byte);
        }
      }
    }

    _appendBarcodeByte(byte) {
      this._barcodeBuf.push(byte);
      if (byte === 0x0D) this._flushBarcodeNow();
      else this._scheduleBarcodeFlush();
    }

    _scheduleBarcodeFlush() {
      if (this._barcodeTimer) clearTimeout(this._barcodeTimer);
      if (this._idleFlushMs > 0) {
        this._barcodeTimer = setTimeout(() => this._flushBarcodeNow(), this._idleFlushMs);
      }
    }

    _flushBarcodeNow() {
      if (this._barcodeTimer) { clearTimeout(this._barcodeTimer); this._barcodeTimer = null; }
      if (this._barcodeBuf.length > 0) {
        const payload = new Uint8Array(this._barcodeBuf);
        this._barcodeBuf = [];
        this._onBarcodeData(payload);
      }
    }

    reset() {
      if (this._barcodeTimer) { clearTimeout(this._barcodeTimer); this._barcodeTimer = null; }
      this._state = "IDLE";
      this._headerBuf = [];
      this._frameBuf = [];
      this._barcodeBuf = [];
    }
  }

  class VoiSerialClient {
    constructor(callbacks = {}) {
      this.cb = callbacks;
      this.port = null;
      this.connectionOptions = loadSavedSerialConfig() || { baudRate: 115200, stopBits: 1 };
      this.brokerConnected = false; // unified connected flag
      this.lastError = null;
      this.dirtyPorts = {};
      this.deviceInfoByPort = {};
      this.txPacing = { chunkSize: 32, delayMs: 20 };

      this._reader = null;
      this._writer = null;
      this._readLoopPromise = null;
      this._closing = false;
      this._queue = Promise.resolve();
      this._pending = null;

      this._demux = new SerialStreamDemux({
        onFrame: (frameBytes) => this._handleFrame(frameBytes),
        onBarcodeData: (dataBytes) => this._handleBarcode(dataBytes),
      });

      if (typeof navigator !== "undefined" && navigator.serial) {
        navigator.serial.addEventListener("disconnect", (ev) => {
          if (this.port && ev.target === this.port) {
            this.lastError = "Serial device disconnected";
            this.disconnect(true);
          }
        });
      }
    }

    static isSupported() {
      return typeof navigator !== "undefined" && "serial" in navigator;
    }

    _emitStatus() {
      if (this.cb.onStatus) this.cb.onStatus(this.getStatus());
    }

    _emitLog(direction, topic, preview) {
      if (this.cb.onLog) {
        this.cb.onLog({ ts: timeStr(), direction, port: 1, topic, preview });
      }
    }

    getStatus() {
      return {
        transport: "serial",
        brokerConnected: this.brokerConnected,
        lastError: this.lastError,
        gatewayOnline: this.brokerConnected,
        gatewayInfo: {
          clientID: "Direct Web Serial",
          MAC: `${this.connectionOptions.baudRate} 8N${this.connectionOptions.stopBits}`,
          ports: 1,
        },
        portCount: 1,
        dirtyPorts: { ...this.dirtyPorts },
        deviceInfoByPort: { ...this.deviceInfoByPort },
        isController: this.brokerConnected,
        lockHolder: null,
        serialConfig: { ...this.connectionOptions },
        serialSummary: `${this.connectionOptions.baudRate} 8N${this.connectionOptions.stopBits}`,
        config: { mode: "serial", host: "Local COM/tty", port: this.connectionOptions.baudRate },
      };
    }

    async requestPort() {
      if (!VoiSerialClient.isSupported()) {
        throw new Error("Web Serial API is not supported in this browser (use desktop Chrome or Edge).");
      }
      return await navigator.serial.requestPort();
    }

    async probePort(port, { baudRate, stopBits, signal = null } = {}) {
      if (signal?.aborted) return { succ: false, aborted: true };
      const b = Number(baudRate);
      const s = Number(stopBits);

      try {
        await port.open({ baudRate: b, dataBits: 8, stopBits: s, parity: "none", flowControl: "none" });
      } catch (err) {
        return { succ: false, fatal: true, error: err };
      }

      let reader = null;
      let writer = null;
      let readerCanceled = false;
      let matchedCleanly = false;
      let accumulated = "";
      let idleTimer = null;
      let hardTimer = null;

      const initialTimeoutMs = b <= 2400 ? 500 : 250;
      const streamExtendMs = b <= 2400 ? 650 : 300;
      const maxDurationMs = 2500;

      const clearTimers = () => {
        if (idleTimer) clearTimeout(idleTimer);
        if (hardTimer) clearTimeout(hardTimer);
        idleTimer = null;
        hardTimer = null;
      };
      const cancelOnce = () => {
        if (reader && !readerCanceled) {
          readerCanceled = true;
          reader.cancel().catch(() => {});
        }
      };
      const onAbort = () => { clearTimers(); cancelOnce(); };
      const armIdle = (ms) => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(cancelOnce, ms);
      };

      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      try {
        writer = port.writable.getWriter();
        reader = port.readable.getReader();
        const qrysFrame = global.VoiProtocol.frameQueryCommand(global.VoiProtocol.COMMANDS.GET_DEVICE_INFO, "none", "current");
        armIdle(initialTimeoutMs);
        hardTimer = setTimeout(cancelOnce, maxDurationMs);
        await writer.write(stringToBytes(qrysFrame));

        while (!signal?.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value && value.length > 0) {
            accumulated += bytesToString(value);
            const hasMarker = accumulated.includes("Product Name") || accumulated.includes("Firmware Version");
            const hasHeader = accumulated.includes("\x02\x010000");
            if (hasMarker && accumulated.includes(";\x03")) {
              matchedCleanly = true;
              break;
            }
            if (hasMarker || hasHeader) armIdle(streamExtendMs);
          }
        }
      } catch (_) {
        // Probe miss at wrong baud rate
      } finally {
        clearTimers();
        if (signal) signal.removeEventListener("abort", onAbort);
      }

      const valid = !signal?.aborted && (accumulated.includes("Product Name") || accumulated.includes("Firmware Version"));
      if (valid) {
        const info = global.VoiProtocol.parseDeviceInfo(accumulated);
        if (matchedCleanly && !readerCanceled) {
          try { reader?.releaseLock(); } catch (_) {}
          return { succ: true, keepOpen: true, writer, deviceInfo: info, rawResponse: accumulated };
        }
        try { if (reader && !readerCanceled) await reader.cancel(); } catch (_) {}
        try { reader?.releaseLock(); } catch (_) {}
        try { writer?.releaseLock(); } catch (_) {}
        try { await port.close(); } catch (_) {}
        return { succ: true, keepOpen: false, writer: null, deviceInfo: info, rawResponse: accumulated };
      }

      try { if (reader && !readerCanceled) { readerCanceled = true; await reader.cancel(); } } catch (_) {}
      try { reader?.releaseLock(); } catch (_) {}
      try { writer?.releaseLock(); } catch (_) {}
      try { await port.close(); } catch (_) {}
      return { succ: false, aborted: Boolean(signal?.aborted) };
    }

    async autoDetectAndConnect(port, { onProgress = null, signal = null, retryDelayMs = 50 } = {}) {
      if (!port) throw new Error("No serial port provided.");
      if (this.port) await this.disconnect(false);

      const candidates = buildProbeCandidates();
      const total = candidates.length;

      for (let i = 0; i < total; i++) {
        if (signal?.aborted) return { ok: false, reason: "ABORTED" };
        const { baudRate, stopBits } = candidates[i];
        if (onProgress) onProgress({ baudRate, stopBits, attempt: i + 1, total });

        const probe = await this.probePort(port, { baudRate, stopBits, signal });
        if (probe.fatal) {
          this.lastError = probe.error?.message || "Failed to open serial port";
          this._emitStatus();
          return { ok: false, reason: "PORT_ERROR", error: this.lastError };
        }
        if (probe.aborted || signal?.aborted) {
          if (probe.succ && probe.keepOpen) {
            try { probe.writer?.releaseLock(); } catch (_) {}
            try { await port.close(); } catch (_) {}
          }
          return { ok: false, reason: "ABORTED" };
        }

        if (probe.succ) {
          this._closing = false;
          this._demux.reset();
          this.connectionOptions = { baudRate, stopBits };
          if (!probe.keepOpen) {
            await port.open({ baudRate, dataBits: 8, stopBits, parity: "none", flowControl: "none" });
            this._writer = port.writable.getWriter();
          } else {
            this._writer = probe.writer;
          }
          this.port = port;
          this.brokerConnected = true;
          this.lastError = null;
          this.dirtyPorts = { 1: false };
          this.deviceInfoByPort = { 1: probe.deviceInfo };
          saveSerialConfig(this.connectionOptions);
          this._readLoopPromise = this._startReadLoop(port);
          this._emitStatus();
          return { ok: true, baudRate, stopBits, deviceInfo: probe.deviceInfo };
        }

        if (i < total - 1 && retryDelayMs > 0) {
          await sleepAbortable(retryDelayMs, signal);
        }
      }

      this.lastError = "No VOI reader detected across 1200–115200 baud (8N1/8N2).";
      this._emitStatus();
      return { ok: false, reason: "NOT_FOUND", error: this.lastError };
    }

    async connectManual(port, { baudRate = 115200, stopBits = 1 } = {}) {
      if (!port) throw new Error("No serial port provided.");
      if (this.port) await this.disconnect(false);

      this._closing = false;
      this._demux.reset();
      this.connectionOptions = { baudRate: Number(baudRate), stopBits: Number(stopBits) };

      await port.open({
        baudRate: this.connectionOptions.baudRate,
        dataBits: 8,
        stopBits: this.connectionOptions.stopBits,
        parity: "none",
        flowControl: "none",
      });
      this.port = port;
      this._writer = port.writable.getWriter();
      this.brokerConnected = true;
      this.lastError = null;
      this.dirtyPorts = { 1: false };
      this._readLoopPromise = this._startReadLoop(port);

      const infoRes = await this.queryDeviceInfo(1);
      if (infoRes.ok) saveSerialConfig(this.connectionOptions);
      this._emitStatus();
      return { ok: true, baudRate: this.connectionOptions.baudRate, stopBits: this.connectionOptions.stopBits };
    }

    async _startReadLoop(port) {
      while (port.readable && !this._closing) {
        try {
          this._reader = port.readable.getReader();
          while (!this._closing) {
            const { value, done } = await this._reader.read();
            if (done) break;
            if (value && value.length > 0) this._demux.push(value);
          }
        } catch (_) {
          if (this._closing) break;
        } finally {
          try { this._reader?.releaseLock(); } catch (_) {}
          this._reader = null;
        }
      }
    }

    async disconnect(emit = true) {
      this._closing = true;
      if (this._pending && !this._pending.done) {
        this._pending.done = true;
        clearTimeout(this._pending.timer);
        this._pending.resolve({ ok: false, status: "disconnected", error: "Serial port closed" });
        this._pending = null;
      }
      this._demux.reset();
      try { if (this._reader) await this._reader.cancel(); } catch (_) {}
      try { this._reader?.releaseLock(); } catch (_) {}
      try { this._writer?.releaseLock(); } catch (_) {}
      try { if (this._readLoopPromise) await this._readLoopPromise; } catch (_) {}
      try { if (this.port) await this.port.close(); } catch (_) {}
      this._reader = null;
      this._writer = null;
      this._readLoopPromise = null;
      this.port = null;
      this.brokerConnected = false;
      this.dirtyPorts = {};
      if (emit) this._emitStatus();
    }

    _handleFrame(frameBytes) {
      const raw = bytesToString(frameBytes);
      this._emitLog("rx", "COM/tty", JSON.stringify(raw));
      if (this._pending && !this._pending.done) {
        this._pending.done = true;
        clearTimeout(this._pending.timer);
        const parsed = global.VoiProtocol.parseVoiResponse(raw);
        this._pending.resolve(parsed);
        this._pending = null;
      }
    }

    _handleBarcode(dataBytes) {
      const raw = bytesToString(dataBytes);
      if (!raw || !raw.replace(/[\r\n]+/g, "")) return;
      this._emitLog("rx", "COM/tty", JSON.stringify(raw));
      if (this.cb.onScan) {
        this.cb.onScan({
          date: dateStr(),
          time: timeStr().slice(0, 8),
          port: 1,
          data: global.VoiProtocol.formatReadableScan(raw),
          raw,
        });
      }
    }

    _enqueue(fn) {
      const next = this._queue.then(fn, fn);
      this._queue = next.catch(() => {});
      return next;
    }

    setTxPacing({ chunkSize, delayMs } = {}) {
      const sz = Math.max(0, Math.min(4096, parseInt(chunkSize, 10) || 0));
      const dl = Math.max(0, Math.min(2000, parseInt(delayMs, 10) || 0));
      this.txPacing = { chunkSize: sz, delayMs: dl };
    }

    async _writeBytesPaced(bytes) {
      const sz = this.txPacing?.chunkSize || 0;
      const dl = this.txPacing?.delayMs || 0;
      if (!sz || bytes.length <= sz) {
        await this._writer.write(bytes);
        return 1;
      }
      let chunks = 0;
      for (let off = 0; off < bytes.length; off += sz) {
        const slice = bytes.subarray(off, Math.min(off + sz, bytes.length));
        await this._writer.write(slice);
        chunks++;
        if (off + sz < bytes.length && dl > 0) {
          await new Promise((r) => setTimeout(r, dl));
        }
      }
      return chunks;
    }

    async sendRawTrigger(_port, rawText) {
      return this._enqueue(async () => {
        if (!this._writer || !this.brokerConnected) throw new Error("Serial port not connected");
        const n = await this._writeBytesPaced(stringToBytes(rawText));
        const suffix = n > 1 ? ` [${n} chunks]` : "";
        this._emitLog("tx", "COM/tty", JSON.stringify(rawText) + suffix);
        return { ok: true, topic: "COM/tty", sent: rawText };
      });
    }

    async exchangeFrame(_port, frame, timeoutSec = 1.5) {
      const waitMs = Math.round((timeoutSec || 1.5) * 1000);
      return this._enqueue(() => new Promise(async (resolve) => {
        if (!this._writer || !this.brokerConnected) {
          return resolve({ ok: false, status: "error", error: "Serial port not connected", raw: "", body: "", clean: "" });
        }
        const pending = {
          done: false,
          resolve,
          timer: null,
        };
        this._pending = pending;
        try {
          const n = await this._writeBytesPaced(stringToBytes(frame));
          const suffix = n > 1 ? ` [${n} chunks]` : "";
          this._emitLog("tx", "COM/tty", JSON.stringify(frame) + suffix);
          if (!pending.done) {
            pending.timer = setTimeout(() => {
              if (!pending.done) {
                pending.done = true;
                this._pending = null;
                this._demux.abortFrame();
                resolve({ ok: false, status: "timeout", error: `No response on serial port within ${(waitMs / 1000).toFixed(1)}s`, raw: "", body: "", clean: "" });
              }
            }, waitMs);
          }
        } catch (err) {
          if (!pending.done) {
            pending.done = true;
            clearTimeout(pending.timer);
            this._pending = null;
            resolve({ ok: false, status: "error", error: err.message, raw: "", body: "", clean: "" });
          }
        }
      }));
    }

    async sendCommand(port, command, permanent = false, timeoutSec = 1.5) {
      // Note: RS-232 232* commands ARE allowed in Direct Serial mode!
      const frame = global.VoiProtocol.frameWriteCommand(command, permanent);
      const res = await this.exchangeFrame(port, frame, timeoutSec);
      if (res.ok && !permanent) {
        this.dirtyPorts[1] = true;
        this._emitStatus();
      }
      return res;
    }

    async queryParameter(port, paramId, valueType = "current", parameterType = "current", timeoutSec = 1.5) {
      const frame = global.VoiProtocol.frameQueryCommand(paramId, valueType, parameterType);
      const res = await this.exchangeFrame(port, frame, timeoutSec);
      if (res.ok && paramId && (valueType === "current" || valueType === "default")) {
        res.attributes = global.VoiProtocol.parseParameterAttributes(paramId, res.raw);
      } else {
        res.attributes = {};
      }
      return res;
    }

    async queryDeviceInfo(port = 1) {
      const res = await this.queryParameter(port, global.VoiProtocol.COMMANDS.GET_DEVICE_INFO, "none", "current", 2.0);
      if (res.ok) {
        const info = global.VoiProtocol.parseDeviceInfo(res.raw);
        this.deviceInfoByPort[1] = info;
        res.deviceInfo = info;
        this._emitStatus();
      }
      return res;
    }

    async syncGroup(port, group) {
      const ids = global.VoiProtocol.PARAMETER_GROUPS[group] || [];
      const values = {};
      const errors = [];
      for (const pid of ids) {
        const res = await this.queryParameter(port, pid);
        if (res.ok) values[pid] = res.attributes || {};
        else errors.push({ paramId: pid, error: res.error || res.status });
      }
      return { ok: errors.length === 0, port: 1, group, values, errors };
    }

    async saveSettingsOnDevice(port = 1) {
      const VP = global.VoiProtocol;
      const steps = [];
      const dfmRes = await this.queryParameter(port, VP.COMMANDS.GET_DATA_FORMAT_STRINGS, "none", "current", 2.5);
      if (dfmRes.ok) {
        const dfmStr = VP.extractDataString(dfmRes.raw, VP.COMMANDS.GET_DATA_FORMAT_STRINGS);
        for (const fmt of VP.splitFormatStrings(dfmStr)) {
          const r = await this.sendCommand(port, VP.COMMANDS.ADD_DATA_FORMAT_STRINGS + fmt, true, 3.0);
          steps.push({ step: "DFMADD", ok: r.ok });
        }
      }
      const allRes = await this.queryParameter(port, "", "current", "current", 6.0);
      if (!allRes.ok) {
        return { ok: false, error: allRes.error || `Bulk query failed (${allRes.status || "timeout"})`, steps };
      }
      let sendStr = VP.purgeQueryCommands(allRes.raw);
      if (!VP.containsParameterGroup(sendStr, "NR3")) {
        const nr3Res = await this.queryParameter(port, "NR3", "current", "current", 2.5);
        if (nr3Res.ok) {
          const nr3Group = VP.purgeQueryCommands(nr3Res.raw);
          if (nr3Group) sendStr = VP.appendParameterGroup(sendStr, nr3Group);
        }
      }
      if (sendStr) {
        // Split bulk payload into <= 280 byte chunks so we never overflow VOI's UART RX buffer
        const batches = VP.splitPayloadIntoBatches(sendStr, 280);
        for (let i = 0; i < batches.length; i++) {
          const wRes = await this.sendCommand(port, batches[i], true, 4.0);
          steps.push({ step: `WRITE_BATCH_${i + 1}`, ok: wRes.ok, status: wRes.status });
        }
      }
      const savRes = await this.sendCommand(port, VP.COMMANDS.SAVE_AS_CUSTOM_DEFAULTS, true, 5.0);
      steps.push({ step: "CUSSAV", ok: savRes.ok, status: savRes.status });
      if (savRes.ok) {
        this.dirtyPorts[1] = false;
        this._emitStatus();
        return { ok: true, steps };
      }
      return {
        ok: false,
        error: savRes.error || `@CUSSAV failed (${savRes.status || "no ACK"})`,
        steps,
      };
    }

    async loadCustomDefaults(port = 1) {
      const res = await this.sendCommand(port, global.VoiProtocol.COMMANDS.RESTORE_CUSTOM_DEFAULTS, true, 2.0);
      if (res.ok) { this.dirtyPorts[1] = false; this._emitStatus(); }
      return res;
    }

    async restoreFactoryDefaults(port = 1) {
      const res = await this.sendCommand(port, global.VoiProtocol.COMMANDS.RESTORE_FACTORY_DEFAULTS, false, 2.0);
      if (res.ok) { this.dirtyPorts[1] = false; this._emitStatus(); }
      return res;
    }

    async captureRawResponse(cmdBytes, {
      firstByteTimeoutMs = 4000,
      idleTimeoutMs = 700,
      maxTimeoutMs = 35000,
      checkComplete = null,
      onProgress = null,
    } = {}) {
      if (!this.port || !this._writer) {
        return { data: new Uint8Array(0), chunks: 0, timedOut: true };
      }
      return this._enqueue(async () => {
        if (!this.port || !this._writer) {
          return { data: new Uint8Array(0), chunks: 0, timedOut: true };
        }
        const chunks = [];
        let totalLen = 0;

        const merge = () => {
          const out = new Uint8Array(totalLen);
          let off = 0;
          for (const c of chunks) { out.set(c, off); off += c.length; }
          return out;
        };

        return new Promise(async (resolve) => {
          let settled = false;
          let firstTimer = null;
          let idleTimer = null;
          let maxTimer = null;

          const finish = (timedOut) => {
            if (settled) return;
            settled = true;
            clearTimeout(firstTimer);
            clearTimeout(idleTimer);
            clearTimeout(maxTimer);
            this._demux.stopRawCapture();
            resolve({ data: merge(), chunks: chunks.length, timedOut });
          };

          const armIdle = (ms = idleTimeoutMs) => {
            clearTimeout(idleTimer);
            idleTimer = setTimeout(() => finish(false), ms);
          };

          this._demux.startRawCapture((chunk) => {
            if (settled) return;
            clearTimeout(firstTimer);
            chunks.push(new Uint8Array(chunk));
            totalLen += chunk.length;
            if (onProgress) onProgress({ bytes: totalLen, chunks: chunks.length });
            if (checkComplete) {
              const status = checkComplete(merge());
              if (status === "complete" || status === "abort") {
                finish(false);
                return;
              }
              if (status === "post_idle") {
                armIdle(180);
                return;
              }
            }
            armIdle(idleTimeoutMs);
          });

          firstTimer = setTimeout(() => finish(true), firstByteTimeoutMs);
          maxTimer = setTimeout(() => finish(true), maxTimeoutMs);

          try {
            await this._writer.write(cmdBytes);
          } catch (_) {
            finish(true);
          }
        });
      });
    }

    async getImage(_port = 1, imageType = 0, imageNo = 99, { onProgress = null } = {}) {
      if (!this.port || !this._writer) {
        return { ok: false, imageData: new Uint8Array(0), mimeType: "image/jpeg", ext: "jpg", byteCount: 0, hexHeader: "", error: "Serial port not connected" };
      }
      const cmdStr = `IMGGET${Number(imageType)}T1R2F1Q${Number(imageNo)}I`;
      const framed = global.VoiProtocol.frameWriteCommand(cmdStr, true);
      const cmdBytes = stringToBytes(framed);
      this._emitLog("tx", "COM/tty", JSON.stringify(framed));

      const IC = global.VoiImageCanvas;
      const res = await this.captureRawResponse(cmdBytes, {
        firstByteTimeoutMs: 4000,
        idleTimeoutMs: 700,
        maxTimeoutMs: 35000,
        onProgress,
        checkComplete: (buf) => {
          const extracted = IC ? IC.extractImageFromResponse(buf) : null;
          if (extracted) {
            if (buf.length >= 2 && buf[buf.length - 2] === 0x3B && buf[buf.length - 1] === 0x03) {
              return "complete";
            }
            return "post_idle";
          }
          if (buf.length >= 9 && buf.length < 128 && buf[0] === 0x02) {
            const end2 = buf[buf.length - 2];
            const end1 = buf[buf.length - 1];
            const stByte = buf[buf.length - 3];
            if (end2 === 0x3B && end1 === 0x03 && (stByte === 0x15 || stByte === 0x05)) {
              return "abort";
            }
          }
          return false;
        },
      });

      const extracted = IC ? IC.extractImageFromResponse(res.data) : null;
      const hexHeader = IC ? IC.hexPreview(res.data, 24) : "";
      if (extracted) {
        this._emitLog("rx", "COM/tty", `IMGGET #${imageNo}: ${extracted.imageData.length} bytes (${extracted.mimeType})`);
        return {
          ok: true,
          imageData: extracted.imageData,
          mimeType: extracted.mimeType,
          ext: extracted.ext,
          byteCount: res.data.length,
          hexHeader,
        };
      }
      const errMsg = res.data.length === 0
        ? "No image data received (timeout — ensure reader has an image in buffer)"
        : `Received ${res.data.length} bytes without valid JPEG/PNG/BMP markers (Header: ${hexHeader})`;
      this._emitLog("err", "COM/tty", errMsg);
      return {
        ok: false,
        imageData: new Uint8Array(0),
        mimeType: "image/jpeg",
        ext: "jpg",
        byteCount: res.data.length,
        hexHeader,
        error: errMsg,
      };
    }
  }

  global.VoiSerialClient = VoiSerialClient;
  global.VoiSerialHelpers = {
    BAUD_RATES,
    AUTO_DETECT_BAUD_ORDER,
    STOP_BITS_OPTIONS,
    loadSavedSerialConfig,
    saveSerialConfig,
    buildProbeCandidates,
    SerialStreamDemux,
  };
})(typeof window !== "undefined" ? window : globalThis);
