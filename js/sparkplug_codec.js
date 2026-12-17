/* Pure-JS Sparkplug B v1.0 Protobuf Encoder/Decoder (zero external dependencies)
 * Matches ICDM-RX/TCP MQTT_ASCII 0.03:
 *   DCMD topic:  spBv1.0/<group>/DCMD/<node>/port<N>_rx
 *   DDATA topic: spBv1.0/<group>/DDATA/<node>/port<N>
 *   Metric "data": datatype 17 (Bytes, field 16) or 12 (String, field 15)
 */
(function (global) {
  "use strict";

  const DATATYPE_STRING = 12;
  const DATATYPE_BYTES = 17;

  function encodeVarint(value) {
    let v = BigInt(value);
    if (v < 0n) v += 1n << 64n;
    const out = [];
    while (true) {
      let b = Number(v & 0x7Fn);
      v >>= 7n;
      if (v > 0n) out.push(b | 0x80);
      else { out.push(b); break; }
    }
    return out;
  }

  function decodeVarint(buf, pos) {
    let result = 0n;
    let shift = 0n;
    while (pos < buf.length) {
      const b = buf[pos++];
      result |= BigInt(b & 0x7F) << shift;
      if ((b & 0x80) === 0) return [Number(result), pos];
      shift += 7n;
      if (shift > 64n) throw new Error("Invalid Sparkplug B varint");
    }
    throw new Error("Truncated Sparkplug B varint");
  }

  function encodeTag(fieldNum, wireType) {
    return encodeVarint((fieldNum << 3) | wireType);
  }

  function encodeBytesField(fieldNum, bytes) {
    return [...encodeTag(fieldNum, 2), ...encodeVarint(bytes.length), ...bytes];
  }

  function encodeVarintField(fieldNum, value) {
    return [...encodeTag(fieldNum, 0), ...encodeVarint(value)];
  }

  function latin1ToBytes(str) {
    const out = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xFF;
    return out;
  }

  function bytesToLatin1(bytes) {
    let s = "";
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return s;
  }

  function encodeDcmdPayload(dataBytes, metricName = "data", asBytes = true, seq = null) {
    const nowMs = Date.now();
    const nameBytes = new TextEncoder().encode(metricName);
    const metric = [
      ...encodeBytesField(1, nameBytes),
      ...encodeVarintField(3, nowMs),
      ...encodeVarintField(4, asBytes ? DATATYPE_BYTES : DATATYPE_STRING),
      ...encodeBytesField(asBytes ? 16 : 15, dataBytes),
    ];

    const payload = [
      ...encodeVarintField(1, nowMs),
      ...encodeBytesField(2, metric),
    ];
    if (seq !== null && seq !== undefined) {
      payload.push(...encodeVarintField(3, seq & 0xFF));
    }
    return new Uint8Array(payload);
  }

  function decodeMetric(buf) {
    let pos = 0;
    const metric = {};
    while (pos < buf.length) {
      let tag;
      [tag, pos] = decodeVarint(buf, pos);
      const fieldNum = tag >> 3;
      const wireType = tag & 0x07;

      if (wireType === 0) {
        let val;
        [val, pos] = decodeVarint(buf, pos);
        if (fieldNum === 3) metric.timestamp = val;
        else if (fieldNum === 4) metric.datatype = val;
        else if (fieldNum === 10) metric.intValue = val;
        else if (fieldNum === 11) metric.longValue = val;
        else if (fieldNum === 14) metric.booleanValue = Boolean(val);
      } else if (wireType === 1) {
        pos += 8;
      } else if (wireType === 2) {
        let len;
        [len, pos] = decodeVarint(buf, pos);
        const slice = buf.subarray(pos, pos + len);
        pos += len;
        if (fieldNum === 1) metric.name = new TextDecoder().decode(slice);
        else if (fieldNum === 15) { metric.stringValue = bytesToLatin1(slice); metric.rawBytes = slice; }
        else if (fieldNum === 16) { metric.bytesValue = slice; metric.rawBytes = slice; }
      } else if (wireType === 5) {
        pos += 4;
      } else {
        break;
      }
    }
    return metric;
  }

  function decodeSparkplugPayload(buf) {
    const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    let pos = 0;
    const out = { timestamp: null, seq: null, metrics: [] };
    while (pos < u8.length) {
      let tag;
      [tag, pos] = decodeVarint(u8, pos);
      const fieldNum = tag >> 3;
      const wireType = tag & 0x07;

      if (wireType === 0) {
        let val;
        [val, pos] = decodeVarint(u8, pos);
        if (fieldNum === 1) out.timestamp = val;
        else if (fieldNum === 3) out.seq = val;
      } else if (wireType === 1) {
        pos += 8;
      } else if (wireType === 2) {
        let len;
        [len, pos] = decodeVarint(u8, pos);
        const slice = u8.subarray(pos, pos + len);
        pos += len;
        if (fieldNum === 2) out.metrics.push(decodeMetric(slice));
      } else if (wireType === 5) {
        pos += 4;
      } else {
        break;
      }
    }
    return out;
  }

  function extractSerialBytes(buf) {
    const decoded = decodeSparkplugPayload(buf);
    const byName = decoded.metrics.find((m) => m.name === "data" && m.rawBytes);
    if (byName) return byName.rawBytes;
    const anyRaw = decoded.metrics.find((m) => m.rawBytes);
    return anyRaw ? anyRaw.rawBytes : null;
  }

  global.SparkplugCodec = {
    DATATYPE_STRING,
    DATATYPE_BYTES,
    latin1ToBytes,
    bytesToLatin1,
    encodeDcmdPayload,
    decodeSparkplugPayload,
    extractSerialBytes,
  };
})(typeof window !== "undefined" ? window : globalThis);
