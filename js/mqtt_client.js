/* Browser MQTT Client over WSS (EMQX port 8084)
 * Features:
 *   - Default MQTT (JSON) & Sparkplug B (Protobuf)
 *   - Single-Controller Lock (retained icdm-tcp/control-lock + heartbeat + Auto-claim / Release / Force Takeover)
 *   - Multi-Subscriber Monitor (Read-Only) mode for unlimited barcode scan viewers
 *   - Per-port serialized VOI request/response queue
 */
(function (global) {
  "use strict";

  const LOCK_STALE_MS = 45000;
  const HEARTBEAT_MS = 15000;

  function randomId() {
    const arr = new Uint8Array(4);
    if (global.crypto && global.crypto.getRandomValues) {
      global.crypto.getRandomValues(arr);
    } else {
      for (let i = 0; i < 4; i++) arr[i] = Math.floor(Math.random() * 256);
    }
    return "voi-web-" + Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
  }

  function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function timeStr() {
    const d = new Date();
    return d.toTimeString().slice(0, 8) + "." + String(d.getMilliseconds()).padStart(3, "0");
  }

  function dateStr() {
    return new Date().toISOString().slice(0, 10);
  }

  class VoiMqttClient {
    constructor(callbacks = {}) {
      this.cb = callbacks;
      this.client = null;
      this.clientId = randomId();
      this.config = null;

      this.brokerConnected = false;
      this.lastError = null;
      this.gatewayOnline = null;
      this.gatewayInfo = {};
      this.portCount = 4;
      this.dirtyPorts = {};
      this.deviceInfoByPort = {};

      // Single-Controller Lock state
      this.isController = false;
      this.lockHolder = null; // { clientId, operator, ts } | null
      this._heartbeatTimer = null;
      this._autoClaimTimer = null;
      this._receivedInitialLock = false;

      // Per-port command serialization
      this._portChains = {};
      this._pending = {};
      this._rawCapture = {};
      this._spbSeq = 0;
      this.txPacing = { chunkSize: 32, delayMs: 20 };

      if (typeof window !== "undefined") {
        window.addEventListener("beforeunload", () => {
          if (this.isController && this.client && this.brokerConnected) {
            this._publishLockClear();
          }
        });
      }
    }

    _emitStatus() {
      if (this.cb.onStatus) this.cb.onStatus(this.getStatus());
    }

    _emitLog(direction, port, topic, preview) {
      if (this.cb.onLog) {
        this.cb.onLog({ ts: timeStr(), direction, port, topic, preview });
      }
    }

    getStatus() {
      return {
        clientId: this.clientId,
        brokerConnected: this.brokerConnected,
        lastError: this.lastError,
        gatewayOnline: this.gatewayOnline,
        gatewayInfo: this.gatewayInfo,
        portCount: this.portCount,
        dirtyPorts: { ...this.dirtyPorts },
        deviceInfoByPort: { ...this.deviceInfoByPort },
        isController: this.isController,
        lockHolder: this.lockHolder,
        config: this.config ? { ...this.config, password: "" } : null,
      };
    }

    _lockTopic() {
      const base = (this.config?.topicBase || "icdm-tcp").replace(/^\/+|\/+$/g, "");
      return `${base}/control-lock`;
    }

    connect(cfg) {
      this.disconnect(false);
      this.config = {
        host: (cfg.host || "").trim(),
        port: parseInt(cfg.port, 10) || 8084,
        path: (cfg.path || "/mqtt").trim() || "/mqtt",
        useTls: cfg.useTls !== false,
        username: (cfg.username || "").trim(),
        password: cfg.password || "",
        operator: (cfg.operator || "").trim() || this.clientId,
        mode: (cfg.mode || "default").toLowerCase(),
        topicBase: (cfg.topicBase || "icdm-tcp").trim().replace(/^\/+|\/+$/g, ""),
        pubTopicTemplate: (cfg.pubTopicTemplate || "port{port}/rx").trim().replace(/^\/+|\/+$/g, ""),
        subTopicTemplate: (cfg.subTopicTemplate || "port{port}/tx").trim().replace(/^\/+|\/+$/g, ""),
        qos: parseInt(cfg.qos, 10) || 0,
        spbGroup: (cfg.spbGroup || "Pepperl-Fuchs").trim(),
        spbNode: (cfg.spbNode || "DeviceMaster").trim(),
        timeoutSec: parseFloat(cfg.timeoutSec) || 5.0,
      };

      this.lastError = null;
      this.brokerConnected = false;
      this.isController = false;
      this.lockHolder = null;
      this._receivedInitialLock = false;

      const proto = this.config.useTls ? "wss" : "ws";
      const path = this.config.path.startsWith("/") ? this.config.path : `/${this.config.path}`;
      const url = `${proto}://${this.config.host}:${this.config.port}${path}`;

      const opts = {
        clientId: this.clientId,
        clean: true,
        connectTimeout: 10000,
        reconnectPeriod: 4000,
      };
      if (this.config.username) {
        opts.username = this.config.username;
        opts.password = this.config.password;
      }

      if (typeof global.mqtt === "undefined") {
        this.lastError = "mqtt.js library failed to load from CDN.";
        this._emitStatus();
        return;
      }

      const client = global.mqtt.connect(url, opts);
      this.client = client;

      client.on("connect", () => {
        if (this.client !== client) return;
        this.brokerConnected = true;
        this.lastError = null;
        this._subscribeTopics();
        this._scheduleAutoClaim();
        this._emitStatus();
      });

      client.on("reconnect", () => {
        if (this.client !== client) return;
        this.brokerConnected = false;
        this._emitStatus();
      });

      client.on("close", () => {
        if (this.client !== client) return;
        this.brokerConnected = false;
        this._stopHeartbeat();
        this._emitStatus();
      });

      client.on("error", (err) => {
        if (this.client !== client) return;
        this.lastError = err ? (err.message || String(err)) : "MQTT connection error";
        this._emitStatus();
      });

      client.on("message", (topic, payloadBuf) => {
        if (this.client !== client) return;
        this._onMessage(topic, payloadBuf);
      });
    }

    disconnect(emit = true) {
      clearTimeout(this._autoClaimTimer);
      this._stopHeartbeat();
      const oldClient = this.client;
      const wasController = this.isController && this.brokerConnected;
      this.client = null;
      this.brokerConnected = false;
      this.isController = false;
      this.lockHolder = null;

      if (oldClient) {
        if (wasController) {
          let closed = false;
          const finishClose = (force = false) => {
            if (closed) return;
            closed = true;
            try { oldClient.end(force); } catch (_) {}
          };
          const fallback = setTimeout(() => finishClose(true), 500);
          try {
            // Publish QoS 1 empty retained payload and wait for PUBACK before closing socket
            oldClient.publish(this._lockTopic(), "", { qos: 1, retain: true }, () => {
              clearTimeout(fallback);
              finishClose(false);
            });
          } catch (_) {
            clearTimeout(fallback);
            finishClose(true);
          }
        } else {
          try { oldClient.end(true); } catch (_) {}
        }
      }
      if (emit) this._emitStatus();
    }

    _formatTopic(template, port) {
      const base = this.config.topicBase;
      const rendered = template.replace(/\{port\}/gi, String(port));
      return base ? `${base}/${rendered}` : rendered;
    }

    _subscribeTopics() {
      if (!this.client || !this.config) return;
      const qos = this.config.qos;
      const topics = [this._lockTopic()];

      if (this.config.mode === "sparkplug") {
        const g = this.config.spbGroup;
        const n = this.config.spbNode;
        topics.push(
          `spBv1.0/${g}/DDATA/${n}/#`,
          `spBv1.0/${g}/DBIRTH/${n}/#`,
          `spBv1.0/${g}/NBIRTH/${n}`,
          `spBv1.0/${g}/NDEATH/${n}`
        );
      } else {
        const base = this.config.topicBase;
        const subTpl = this.config.subTopicTemplate || "port{port}/tx";
        if (/\{port\}/i.test(subTpl)) {
          for (let p = 1; p <= (this.portCount || 4); p++) {
            topics.push(this._formatTopic(subTpl, p));
          }
        } else {
          topics.push(this._formatTopic(subTpl, 1));
        }
        if (base) {
          topics.push(`${base}/device-info`, `${base}/connection`);
        }
      }

      this.client.subscribe(topics, { qos }, (err) => {
        if (err) {
          this.lastError = `Subscribe failed: ${err.message}`;
          this._emitStatus();
        }
      });
    }

    // ------------------------------------------------------------------
    // Single-Controller Lock Management
    // ------------------------------------------------------------------
    _isLockFresh(holder) {
      if (!holder || !holder.clientId) return false;
      if (!holder.ts) return true;
      return (Date.now() - holder.ts) < LOCK_STALE_MS;
    }

    _scheduleAutoClaim() {
      clearTimeout(this._autoClaimTimer);
      // Wait 700ms for any retained control-lock message from broker
      this._autoClaimTimer = setTimeout(() => {
        if (!this.brokerConnected || this.isController) return;
        if (!this._isLockFresh(this.lockHolder) || this.lockHolder.clientId === this.clientId) {
          this.claimControl(false);
        }
      }, 700);
    }

    claimControl(force = false) {
      if (!this.brokerConnected || !this.client) return false;
      if (!force && this._isLockFresh(this.lockHolder) && this.lockHolder.clientId !== this.clientId) {
        return false;
      }

      const payload = {
        clientId: this.clientId,
        operator: this.config.operator || this.clientId,
        ts: Date.now(),
      };
      this.isController = true;
      this.lockHolder = payload;

      this.client.publish(
        this._lockTopic(),
        JSON.stringify(payload),
        { qos: 0, retain: true }
      );
      this._startHeartbeat();
      this._emitStatus();
      if (this.cb.onLockEvent) {
        this.cb.onLockEvent({ kind: force ? "takeover" : "claimed", holder: payload });
      }
      return true;
    }

    releaseControl() {
      this._stopHeartbeat();
      const wasController = this.isController;
      this.isController = false;
      if (wasController && this.client && this.brokerConnected) {
        this._publishLockClear();
        this.lockHolder = null;
        if (this.cb.onLockEvent) this.cb.onLockEvent({ kind: "released" });
      }
      this._emitStatus();
    }

    _publishLockClear() {
      try {
        this.client.publish(this._lockTopic(), "", { qos: 0, retain: true });
      } catch (_) {}
    }

    _startHeartbeat() {
      this._stopHeartbeat();
      this._heartbeatTimer = setInterval(() => {
        if (!this.isController || !this.brokerConnected || !this.client) return;
        const payload = {
          clientId: this.clientId,
          operator: this.config.operator || this.clientId,
          ts: Date.now(),
        };
        this.lockHolder = payload;
        this.client.publish(this._lockTopic(), JSON.stringify(payload), { qos: 0, retain: true });
      }, HEARTBEAT_MS);
    }

    _stopHeartbeat() {
      if (this._heartbeatTimer) {
        clearInterval(this._heartbeatTimer);
        this._heartbeatTimer = null;
      }
    }

    _handleLockMessage(text) {
      this._receivedInitialLock = true;
      if (!text || !text.trim()) {
        this.lockHolder = null;
        this._emitStatus();
        return;
      }
      try {
        const obj = JSON.parse(text);
        if (!obj || !obj.clientId) {
          this.lockHolder = null;
          this._emitStatus();
          return;
        }
        this.lockHolder = obj;
        if (obj.clientId !== this.clientId && this.isController) {
          // Another operator took over — step down immediately to Monitor mode
          this._stopHeartbeat();
          this.isController = false;
          if (this.cb.onLockEvent) {
            this.cb.onLockEvent({ kind: "stepped_down", holder: obj });
          }
        }
      } catch (_) {
        this.lockHolder = null;
      }
      this._emitStatus();
    }

    // ------------------------------------------------------------------
    // Message Dispatching
    // ------------------------------------------------------------------
    _onMessage(topic, payloadBuf) {
      const u8 = payloadBuf instanceof Uint8Array ? payloadBuf : new Uint8Array(payloadBuf);

      if (topic === this._lockTopic()) {
        const text = new TextDecoder().decode(u8);
        this._handleLockMessage(text);
        return;
      }

      if (this.config.mode === "sparkplug") {
        this._handleSparkplugMessage(topic, u8);
      } else {
        this._handleDefaultMessage(topic, u8);
      }
    }

    _handleDefaultMessage(topic, u8) {
      const base = this.config.topicBase;
      const text = new TextDecoder().decode(u8);

      if (topic === `${base}/device-info`) {
        try {
          const info = JSON.parse(text);
          this.gatewayInfo = info;
          this.gatewayOnline = true;
          if (typeof info.ports === "number" && info.ports > 0) this.portCount = info.ports;
        } catch (_) {
          this.gatewayInfo = { raw: text };
        }
        this._emitStatus();
        return;
      }

      if (topic === `${base}/connection`) {
        try {
          const conn = JSON.parse(text);
          if (typeof conn.online === "boolean") this.gatewayOnline = conn.online;
          else if (typeof conn.online === "string") this.gatewayOnline = conn.online.toLowerCase() === "true";
          else this.gatewayOnline = conn.state !== "broken";
        } catch (_) {
          this.gatewayOnline = false;
        }
        this._emitStatus();
        return;
      }

      const subTpl = this.config.subTopicTemplate || "port{port}/tx";
      const fullTpl = base ? `${base}/${subTpl}` : subTpl;
      let port = 1;
      if (/\{port\}/i.test(fullTpl)) {
        const pattern = "^" + fullTpl.split(/\{port\}/i).map(escapeRegex).join("(\\d+)") + "$";
        const m = topic.match(new RegExp(pattern));
        if (!m) return;
        port = parseInt(m[1], 10);
      } else {
        if (topic !== fullTpl) return;
      }
      this.gatewayOnline = true;

      // Raw binary capture mode (e.g. IMGGET JPEG stream) — unwrap ICDM JSON envelope at Latin-1 byte level without UTF-8 corruption
      if (this._rawCapture[port]) {
        this._rawCapture[port](this._unwrapIcdmChunk(u8));
        return;
      }

      let serialText = text;
      let hwTs = null;
      try {
        const obj = JSON.parse(text);
        if (obj && typeof obj === "object" && "data" in obj) {
          serialText = String(obj.data);
          hwTs = obj.timestamp ?? null;
        }
      } catch (_) {}

      this._dispatchSerialRx(port, topic, serialText, hwTs);
    }

    /**
     * ICDM-RX/TCP MQTT_ASCII 0.03 publishes serial RX as:
     *   {"port": 1, "data": "<raw Latin-1 bytes + JSON escapes>", "timestamp": 12345}
     * Standard UTF-8 TextDecoder / JSON.parse corrupts raw 0x80-0xFF JPEG bytes into U+FFFD,
     * so we unwrap the JSON "data" string directly in Latin-1 (preserving every 0x00-0xFF byte).
     */
    _unwrapIcdmChunk(u8) {
      if (!u8 || !u8.length || u8[0] !== 0x7B) return u8; // not JSON '{' -> already raw binary
      const latin1 = global.SparkplugCodec.bytesToLatin1(u8);
      const dataKeyMatch = latin1.match(/"data"\s*:\s*"/);
      if (!dataKeyMatch) return u8;

      const start = dataKeyMatch.index + dataKeyMatch[0].length;
      // Find the true closing quote of "data" (anchored at the end of the JSON object)
      let end = -1;
      const tailTsMatch = latin1.match(/"\s*,\s*"timestamp"\s*:\s*\d+\s*\}\s*$/);
      if (tailTsMatch && tailTsMatch.index >= start) {
        end = tailTsMatch.index;
      } else {
        const tailEndMatch = latin1.match(/"\s*\}\s*$/);
        if (tailEndMatch && tailEndMatch.index >= start) {
          end = tailEndMatch.index;
        }
      }
      if (end < start) return u8;

      const inner = latin1.slice(start, end);
      let out = "";
      let i = 0;
      while (i < inner.length) {
        const ch = inner[i];
        if (ch === "\\" && i + 1 < inner.length) {
          const nxt = inner[i + 1];
          if (nxt === '"' || nxt === "\\" || nxt === "/") { out += nxt; i += 2; continue; }
          if (nxt === "a") { out += "\x07"; i += 2; continue; }
          if (nxt === "b") { out += "\x08"; i += 2; continue; }
          if (nxt === "t") { out += "\x09"; i += 2; continue; }
          if (nxt === "n") { out += "\x0A"; i += 2; continue; }
          if (nxt === "v") { out += "\x0B"; i += 2; continue; }
          if (nxt === "f") { out += "\x0C"; i += 2; continue; }
          if (nxt === "r") { out += "\x0D"; i += 2; continue; }
          if (nxt === "0") { out += "\x00"; i += 2; continue; }
          if (nxt === "u" && i + 5 < inner.length) {
            const hex4 = inner.slice(i + 2, i + 6);
            if (/^[0-9a-fA-F]{4}$/.test(hex4)) {
              out += String.fromCharCode(parseInt(hex4, 16) & 0xFF);
              i += 6;
              continue;
            }
          }
          // Non-standard escape (e.g. raw 0x5C followed by another byte) -> preserve literal backslash
          out += "\\";
          i++;
          continue;
        }
        out += ch;
        i++;
      }
      return global.SparkplugCodec.latin1ToBytes(out);
    }

    _handleSparkplugMessage(topic, u8) {
      const g = this.config.spbGroup;
      const n = this.config.spbNode;

      if (topic === `spBv1.0/${g}/NDEATH/${n}`) {
        this.gatewayOnline = false;
        this._emitStatus();
        return;
      }
      if (topic === `spBv1.0/${g}/NBIRTH/${n}`) {
        this.gatewayOnline = true;
        this._emitStatus();
        return;
      }

      const m = topic.match(new RegExp(`^spBv1\\.0/${escapeRegex(g)}/DDATA/${escapeRegex(n)}/port(\\d+)`));
      if (!m) return;
      const port = parseInt(m[1], 10);
      this.gatewayOnline = true;

      try {
        const rawBytes = global.SparkplugCodec.extractSerialBytes(u8);
        if (!rawBytes) return;
        if (this._rawCapture[port]) {
          this._rawCapture[port](rawBytes);
          return;
        }
        const serialText = global.SparkplugCodec.bytesToLatin1(rawBytes);
        this._dispatchSerialRx(port, topic, serialText, null);
      } catch (err) {
        this._emitLog("err", port, topic, `Sparkplug decode error: ${err.message}`);
      }
    }

    _dispatchSerialRx(port, topic, serialText, hwTs) {
      this._emitLog("rx", port, topic, JSON.stringify(serialText));

      const pending = this._pending[port];
      if (pending && !pending.done) {
        if (pending.startedFrame || global.VoiProtocol.isVoiResponseFrame(serialText)) {
          pending.startedFrame = true;
          pending.buffer += serialText;
          if (pending.buffer.includes(global.VoiProtocol.ETX)) {
            pending.done = true;
            clearTimeout(pending.timer);
            pending.resolve(pending.buffer);
          }
          return;
        }
      }

      // Unsolicited barcode scan — broadcast to all subscribers (Monitor & Controller alike!)
      if (this.cb.onScan) {
        this.cb.onScan({
          date: dateStr(),
          time: timeStr().slice(0, 8),
          port,
          data: global.VoiProtocol.formatReadableScan(serialText),
          raw: serialText,
          hwTimestamp: hwTs,
        });
      }
    }

    // ------------------------------------------------------------------
    // Publishing (Controller Only!)
    // ------------------------------------------------------------------
    _assertController() {
      if (!this.brokerConnected || !this.client) {
        throw new Error("Not connected to MQTT broker.");
      }
      if (!this.isController) {
        const who = this.lockHolder?.operator || "another operator";
        throw new Error(`Read-Only Monitor mode (controlled by ${who}). Click Take Control first.`);
      }
    }

    _rxTopic(port) {
      if (this.config.mode === "sparkplug") {
        return `spBv1.0/${this.config.spbGroup}/DCMD/${this.config.spbNode}/port${port}_rx`;
      }
      return this._formatTopic(this.config.pubTopicTemplate || "port{port}/rx", port);
    }

    setTxPacing({ chunkSize, delayMs } = {}) {
      const sz = Math.max(0, Math.min(4096, parseInt(chunkSize, 10) || 0));
      const dl = Math.max(0, Math.min(2000, parseInt(delayMs, 10) || 0));
      this.txPacing = { chunkSize: sz, delayMs: dl };
    }

    async _publishSerial(port, payloadStr) {
      this._assertController();
      const topic = this._rxTopic(port);
      let chunkCount = 1;

      if (this.config.mode === "sparkplug") {
        this._spbSeq = (this._spbSeq + 1) & 0xFF;
        const bytes = global.SparkplugCodec.latin1ToBytes(payloadStr);
        const wire = global.SparkplugCodec.encodeDcmdPayload(bytes, "data", true, this._spbSeq);
        this.client.publish(topic, wire, { qos: this.config.qos });
      } else {
        // ICDM-RX/TCP MQTT_ASCII 0.03 forwards the raw MQTT payload bytes verbatim to RS-232
        const rawBytes = global.SparkplugCodec.latin1ToBytes(payloadStr);
        const sz = this.txPacing?.chunkSize || 0;
        const dl = this.txPacing?.delayMs || 0;
        if (!sz || rawBytes.length <= sz) {
          this.client.publish(topic, rawBytes, { qos: this.config.qos });
        } else {
          chunkCount = 0;
          for (let off = 0; off < rawBytes.length; off += sz) {
            this._assertController();
            const slice = rawBytes.subarray(off, Math.min(off + sz, rawBytes.length));
            this.client.publish(topic, slice, { qos: this.config.qos });
            chunkCount++;
            if (off + sz < rawBytes.length && dl > 0) {
              await new Promise((r) => setTimeout(r, dl));
            }
          }
        }
      }

      const suffix = chunkCount > 1 ? ` [${chunkCount} chunks]` : "";
      this._emitLog("tx", port, topic, JSON.stringify(payloadStr) + suffix);
      return topic;
    }

    _enqueue(port, fn) {
      const prev = this._portChains[port] || Promise.resolve();
      const next = prev.then(fn, fn);
      this._portChains[port] = next.catch(() => {});
      return next;
    }

    async sendRawTrigger(port, rawText) {
      return this._enqueue(port, async () => {
        const topic = await this._publishSerial(port, rawText);
        return { ok: true, topic, sent: rawText };
      });
    }

    async exchangeFrame(port, frame, timeoutSec = null) {
      const waitMs = Math.round((timeoutSec || this.config?.timeoutSec || 5.0) * 1000);
      return this._enqueue(port, () => new Promise(async (resolve) => {
        let topic = "";
        const pending = {
          done: false,
          startedFrame: false,
          buffer: "",
          timer: null,
          resolve: (rawResp) => {
            delete this._pending[port];
            const parsed = global.VoiProtocol.parseVoiResponse(rawResp);
            parsed.topic = topic;
            resolve(parsed);
          },
        };
        this._pending[port] = pending;

        try {
          topic = await this._publishSerial(port, frame);
        } catch (err) {
          if (!pending.done) {
            pending.done = true;
            clearTimeout(pending.timer);
            delete this._pending[port];
            resolve({ ok: false, status: "error", error: err.message, raw: "", body: "", clean: "" });
          }
          return;
        }

        if (!pending.done) {
          pending.timer = setTimeout(() => {
            if (!pending.done) {
              pending.done = true;
              delete this._pending[port];
              resolve({
                ok: false,
                status: "timeout",
                error: `No response from VOI on Port ${port} within ${(waitMs / 1000).toFixed(1)}s`,
                raw: "",
                body: "",
                clean: "",
              });
            }
          }, waitMs);
        }
      }));
    }

    async sendCommand(port, command, permanent = false, timeoutSec = null) {
      const upper = String(command || "").trim().replace(/^[#@]/, "").toUpperCase();
      if (upper.startsWith("232") && !/[*&^]$/.test(upper)) {
        return {
          ok: false,
          status: "blocked",
          error: "RS-232 baud/parity commands (232*) are locked in MQTT mode to protect the ICDM serial link.",
        };
      }
      const frame = global.VoiProtocol.frameWriteCommand(command, permanent);
      const res = await this.exchangeFrame(port, frame, timeoutSec);
      if (res.ok && !permanent) {
        this.dirtyPorts[port] = true;
        this._emitStatus();
      }
      return res;
    }

    async queryParameter(port, paramId, valueType = "current", parameterType = "current", timeoutSec = null) {
      const frame = global.VoiProtocol.frameQueryCommand(paramId, valueType, parameterType);
      const res = await this.exchangeFrame(port, frame, timeoutSec);
      if (res.ok && paramId && (valueType === "current" || valueType === "default")) {
        res.attributes = global.VoiProtocol.parseParameterAttributes(paramId, res.raw);
      } else {
        res.attributes = {};
      }
      return res;
    }

    async queryDeviceInfo(port) {
      const res = await this.queryParameter(port, global.VoiProtocol.COMMANDS.GET_DEVICE_INFO, "none", "current");
      if (res.ok) {
        const info = global.VoiProtocol.parseDeviceInfo(res.raw);
        this.deviceInfoByPort[port] = info;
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
      return { ok: errors.length === 0, port, group, values, errors };
    }

    async saveSettingsOnDevice(port) {
      const VP = global.VoiProtocol;
      const steps = [];

      // 1. DFM strings
      const dfmRes = await this.queryParameter(port, VP.COMMANDS.GET_DATA_FORMAT_STRINGS, "none", "current");
      if (dfmRes.ok) {
        const dfmStr = VP.extractDataString(dfmRes.raw, VP.COMMANDS.GET_DATA_FORMAT_STRINGS);
        for (const fmt of VP.splitFormatStrings(dfmStr)) {
          const r = await this.sendCommand(port, VP.COMMANDS.ADD_DATA_FORMAT_STRINGS + fmt, true);
          steps.push({ step: "DFMADD", ok: r.ok });
        }
      }

      // 2. Bulk query (#*)
      const allRes = await this.queryParameter(port, "", "current", "current", Math.max(this.config.timeoutSec, 8));
      if (!allRes.ok) {
        return { ok: false, error: allRes.error || "Bulk query failed", steps };
      }

      let sendStr = VP.purgeQueryCommands(allRes.raw);

      // 3. NR3 firmware omission workaround
      if (!VP.containsParameterGroup(sendStr, "NR3")) {
        const nr3Res = await this.queryParameter(port, "NR3");
        if (nr3Res.ok) {
          const nr3Group = VP.purgeQueryCommands(nr3Res.raw);
          if (nr3Group) sendStr = VP.appendParameterGroup(sendStr, nr3Group);
        }
      }

      // 4. Write all permanent (@) in <= 280 byte batches so we never overflow VOI's UART RX buffer
      if (sendStr) {
        const batches = VP.splitPayloadIntoBatches(sendStr, 280);
        for (let i = 0; i < batches.length; i++) {
          const wRes = await this.sendCommand(port, batches[i], true, Math.max(this.config.timeoutSec, 5));
          steps.push({ step: `WRITE_BATCH_${i + 1}`, ok: wRes.ok, status: wRes.status });
        }
      }

      // 5. Commit @CUSSAV
      const savRes = await this.sendCommand(port, VP.COMMANDS.SAVE_AS_CUSTOM_DEFAULTS, true, Math.max(this.config.timeoutSec, 6));
      steps.push({ step: "CUSSAV", ok: savRes.ok, status: savRes.status });
      if (savRes.ok) {
        this.dirtyPorts[port] = false;
        this._emitStatus();
        return { ok: true, steps };
      }
      return { ok: false, error: savRes.error || `@CUSSAV failed (${savRes.status || "no ACK"})`, steps };
    }

    async loadCustomDefaults(port) {
      const res = await this.sendCommand(port, global.VoiProtocol.COMMANDS.RESTORE_CUSTOM_DEFAULTS, true);
      if (res.ok) {
        this.dirtyPorts[port] = false;
        this._emitStatus();
      }
      return res;
    }

    async restoreFactoryDefaults(port) {
      const res = await this.sendCommand(port, global.VoiProtocol.COMMANDS.RESTORE_FACTORY_DEFAULTS, false);
      if (res.ok) {
        this.dirtyPorts[port] = false;
        this._emitStatus();
      }
      return res;
    }

    async getImage(port = 1, imageType = 0, imageNo = 99, { onProgress = null } = {}) {
      const IC = global.VoiImageCanvas;
      const cmdStr = `IMGGET${Number(imageType)}T1R2F1Q${Number(imageNo)}I`;
      const frame = global.VoiProtocol.frameWriteCommand(cmdStr, true);

      return this._enqueue(port, () => new Promise(async (resolve) => {
        const chunks = [];
        let totalLen = 0;
        let settled = false;
        let firstTimer = null;
        let idleTimer = null;
        let maxTimer = null;

        const merge = () => {
          const out = new Uint8Array(totalLen);
          let off = 0;
          for (const c of chunks) { out.set(c, off); off += c.length; }
          return out;
        };

        const finish = (timedOut) => {
          if (settled) return;
          settled = true;
          clearTimeout(firstTimer);
          clearTimeout(idleTimer);
          clearTimeout(maxTimer);
          delete this._rawCapture[port];

          const buf = merge();
          const extracted = IC ? IC.extractImageFromResponse(buf) : null;
          const hexHeader = IC ? IC.hexPreview(buf, 24) : "";
          if (extracted) {
            this._emitLog("rx", port, "IMGGET", `#${imageNo}: ${extracted.imageData.length} bytes (${extracted.mimeType}) in ${chunks.length} MQTT chunk(s)`);
            resolve({
              ok: true,
              imageData: extracted.imageData,
              mimeType: extracted.mimeType,
              ext: extracted.ext,
              byteCount: buf.length,
              chunks: chunks.length,
              hexHeader,
            });
            return;
          }
          const errMsg = buf.length === 0
            ? "No image data received over MQTT (timeout — ensure reader has an image in buffer)"
            : `Received ${buf.length} bytes across ${chunks.length} MQTT chunk(s) without valid JPEG/PNG/BMP markers (Header: ${hexHeader}). ICDM MQTT_ASCII firmware may be altering binary bytes.`;
          this._emitLog("err", port, "IMGGET", errMsg);
          resolve({
            ok: false,
            imageData: new Uint8Array(0),
            mimeType: "image/jpeg",
            ext: "jpg",
            byteCount: buf.length,
            chunks: chunks.length,
            hexHeader,
            error: errMsg,
          });
        };

        const armIdle = (ms = 2000) => {
          clearTimeout(idleTimer);
          idleTimer = setTimeout(() => finish(false), ms);
        };

        this._rawCapture[port] = (chunk) => {
          if (settled || !chunk || !chunk.length) return;
          clearTimeout(firstTimer);
          chunks.push(new Uint8Array(chunk));
          totalLen += chunk.length;
          if (onProgress) onProgress({ bytes: totalLen, chunks: chunks.length });

          const buf = merge();
          const extracted = IC ? IC.extractImageFromResponse(buf) : null;
          if (extracted) {
            if (buf.length >= 2 && buf[buf.length - 2] === 0x3B && buf[buf.length - 1] === 0x03) {
              finish(false);
              return;
            }
            armIdle(350);
            return;
          }
          if (buf.length >= 9 && buf.length < 128 && buf[0] === 0x02) {
            const end2 = buf[buf.length - 2];
            const end1 = buf[buf.length - 1];
            const stByte = buf[buf.length - 3];
            if (end2 === 0x3B && end1 === 0x03 && (stByte === 0x15 || stByte === 0x05)) {
              finish(false);
              return;
            }
          }
          armIdle(2000);
        };

        try {
          await this._publishSerial(port, frame);
        } catch (err) {
          delete this._rawCapture[port];
          resolve({
            ok: false,
            imageData: new Uint8Array(0),
            mimeType: "image/jpeg",
            ext: "jpg",
            byteCount: 0,
            chunks: 0,
            hexHeader: "",
            error: err.message,
          });
          return;
        }

        firstTimer = setTimeout(() => finish(true), 6000);
        maxTimer = setTimeout(() => finish(true), 40000);
      }));
    }
  }

  global.VoiMqttClient = VoiMqttClient;
})(typeof window !== "undefined" ? window : globalThis);
