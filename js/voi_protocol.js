/* Pure-JS VOI1000 / VOI1100 RS-232 Protocol Framer & Parser
 * Ported from CleverDeviceService.cs, CommandDefinitions.cs, ActionFunctions.cs
 */
(function (global) {
  "use strict";

  const SOH = "\x01";
  const STX = "\x02";
  const ETX = "\x03";
  const ENQ = "\x05";
  const ACK = "\x06";
  const NAK = "\x15";

  const REQ_HEADER = `~${SOH}0000`;
  const RESP_HEADER = `${STX}${SOH}0000`;

  const COMMANDS = {
    GET_DEVICE_INFO: "QRYSYS",
    RESTORE_FACTORY_DEFAULTS: "FACDEF",
    RESTORE_CUSTOM_DEFAULTS: "CUSDEF",
    SAVE_AS_CUSTOM_DEFAULTS: "CUSSAV",
    SEND_TRIGGER: "SCNTRG1",
    GET_DATA_FORMAT_STRINGS: "DFMQCU",
    ADD_DATA_FORMAT_STRINGS: "DFMADD",
    CLEAR_DATA_FORMAT_STRING: "DFMCLR",
    DISABLE_DATA_FORMAT_STRING: "DFMENA0",
  };

  const PARAMETER_GROUPS = {
    "1d": [
      "128", "EA8", "E13", "UPE", "UPA", "I25", "M25", "C39", "CBA", "C93",
      "CHP", "GS1", "RSS", "CPT", "C11", "ISB", "L25", "S25", "PLY", "MSI",
      "AIM", "IBT", "C49", "16K",
    ],
    "2d": ["PDF", "MPD", "QRC", "MQR", "AZT", "DMC", "MXC", "CSC", "GMC", "ONE"],
    "postal": ["PNT", "ILG", "ROY", "PLA", "KIX", "APL", "JPP"],
    "ocr": ["IDC", "PAS", "CTP"],
    "roi": ["CAD"],
    "formatting": ["CPR", "CSU", "DFM", "AID"],
    "matchcode": ["NR1", "NRE", "GRS", "NGS", "NR3"],
    "performance": ["SAF", "EXP"],
    "system": ["DRT", "TRG", "ILL", "AML", "PWB", "GRB", "GRS", "NGS", "NR3", "232"],
    "trigger": ["SCN", "ORT", "SEN", "RRD"],
  };

  function frameWriteCommand(command, permanent = false) {
    const cmd = String(command || "").trim();
    const body = (cmd.startsWith("#") || cmd.startsWith("@"))
      ? cmd
      : `${permanent ? "@" : "#"}${cmd}`;
    return `${REQ_HEADER}${body};${ETX}`;
  }

  function frameQueryCommand(paramId, valueType = "current", parameterType = "current") {
    const suffixMap = { current: "*", default: "&", range: "^", none: "" };
    const suffix = suffixMap[valueType] !== undefined ? suffixMap[valueType] : "*";
    const prefix = parameterType === "default" ? "" : (parameterType === "saved" ? "@" : "#");
    return `${REQ_HEADER}${prefix}${paramId}${suffix};${ETX}`;
  }

  function isVoiResponseFrame(rawText) {
    if (!rawText) return false;
    return rawText.includes(RESP_HEADER) || (rawText.startsWith(STX) && rawText.endsWith(ETX));
  }

  function parseVoiResponse(rawText) {
    const hasAck = rawText.includes(ACK);
    const hasNak15 = rawText.includes(NAK);
    const hasNak16 = rawText.includes("\x16");
    const hasEnq = rawText.includes(ENQ);

    let status = "ok";
    let statusHex = "";
    let statusDesc = "OK";
    if (hasNak15 || hasNak16) {
      status = "nak";
      statusHex = hasNak15 ? "15" : "16";
      statusDesc = "NAK — Data out of range / invalid query";
    } else if (hasEnq) {
      status = "enq";
      statusHex = "05";
      statusDesc = "ENQ — Invalid Tag or SubTag";
    } else if (hasAck) {
      status = "ack";
      statusHex = "06";
      statusDesc = "OK (ACK)";
    }

    let body = rawText;
    const idx = body.indexOf(RESP_HEADER);
    if (idx >= 0) body = body.slice(idx + RESP_HEADER.length);
    const etxSemi = body.lastIndexOf(`;${ETX}`);
    if (etxSemi >= 0) body = body.slice(0, etxSemi);
    else {
      const etxIdx = body.lastIndexOf(ETX);
      if (etxIdx >= 0) body = body.slice(0, etxIdx);
    }

    const clean = body.replace(/[\x05\x06\x15\x16]/g, "");
    return {
      ok: status === "ack" || status === "ok",
      status,
      statusHex,
      statusDesc,
      raw: rawText,
      body,
      clean,
    };
  }

  function parseParameterAttributes(paramId, rawResponse) {
    const idx = rawResponse.indexOf(paramId);
    if (idx < 0) return {};

    let sub = rawResponse.slice(idx + paramId.length);
    const etxSemi = sub.lastIndexOf(`${ACK};${ETX}`);
    if (etxSemi >= 0) sub = sub.slice(0, etxSemi);
    else {
      const s2 = sub.lastIndexOf(`;${ETX}`);
      if (s2 >= 0) sub = sub.slice(0, s2);
      else {
        const s3 = sub.lastIndexOf(ETX);
        if (s3 >= 0) sub = sub.slice(0, s3);
      }
    }

    const parts = sub.includes(`${ACK},`) ? sub.split(`${ACK},`) : sub.split(",");
    const attrs = {};
    for (const part of parts) {
      const cleanPart = part.replace(/[\x06\x15]/g, "").trim();
      if (cleanPart.length >= 3) {
        attrs[cleanPart.slice(0, 3)] = cleanPart.slice(3);
      }
    }
    return attrs;
  }

  function parseDeviceInfo(rawResponse) {
    const parsed = parseVoiResponse(rawResponse);
    let text = parsed.clean;
    if (text.startsWith("#")) text = text.slice(1);
    if (text.startsWith(COMMANDS.GET_DEVICE_INFO)) text = text.slice(COMMANDS.GET_DEVICE_INFO.length);

    const info = { raw: text.trim() };
    for (const line of text.split(/[\r\n]+/)) {
      const colon = line.indexOf(":");
      if (colon > 0) {
        const k = line.slice(0, colon).trim();
        const v = line.slice(colon + 1).trim();
        if (k) info[k] = v;
      }
    }
    return info;
  }

  function extractDataString(unformatted, prefix) {
    const idx = unformatted.indexOf(prefix);
    if (idx < 0) return "";
    const start = idx + prefix.length;
    let end = unformatted.lastIndexOf(`${ACK};${ETX}`);
    if (end < 0) end = unformatted.lastIndexOf(`;${ETX}`);
    if (end < 0) end = unformatted.length;
    return unformatted.slice(start, end);
  }

  function splitFormatStrings(unformatted) {
    const parts = unformatted.split("Data Format ");
    if (parts.length !== 5) return [];
    const out = [];
    for (let i = 1; i < parts.length; i++) {
      if (parts[i].length >= 5) {
        const fmt = parts[i].slice(2, parts[i].length - 3);
        if (fmt) out.push(fmt);
      }
    }
    return out;
  }

  function purgeQueryCommands(recData) {
    const hashIdx = recData.indexOf("#");
    if (hashIdx < 0) return "";
    const start = hashIdx + 1;
    const end = recData.lastIndexOf(`;${ETX}`);
    const rawData = recData.slice(start, end > start ? end : recData.length);
    const work = rawData.replace(/\x06/g, "");
    const groups = work.split(";").filter(Boolean);
    const cleanGroups = [];

    for (const group of groups) {
      if (group.startsWith("ALL")) continue;
      const entries = group.split(",").filter(Boolean);
      if (!entries.length) continue;
      const prefix = entries[0].length >= 3 ? entries[0].slice(0, 3) : "";
      const cleanEntries = [];

      for (const entry of entries) {
        let isQuery = false;
        if (entry.length === 3) isQuery = true;
        else if (entry.length === 6 && prefix && entry.startsWith(prefix)) isQuery = true;
        if (!isQuery) cleanEntries.push(entry);
      }

      if (cleanEntries.length) {
        if (prefix && !cleanEntries[0].startsWith(prefix)) {
          cleanEntries[0] = prefix + cleanEntries[0];
        }
        cleanGroups.push(cleanEntries.join(","));
      }
    }
    return cleanGroups.join(";");
  }

  function containsParameterGroup(payload, paramId) {
    if (!payload || paramId.length !== 3) return false;
    return payload.split(";").some((g) => g.startsWith(paramId));
  }

  function appendParameterGroup(payload, group) {
    if (!group) return payload;
    if (!payload) return group;
    return `${payload};${group}`;
  }

  function splitPayloadIntoBatches(payload, maxBatchChars = 280) {
    if (!payload || !payload.trim()) return [];
    const groups = payload.split(";").filter((g) => g.length > 0);
    const batches = [];
    let current = "";
    for (const group of groups) {
      if (!current) {
        current = group;
      } else if (current.length + 1 + group.length <= maxBatchChars) {
        current += ";" + group;
      } else {
        batches.push(current);
        current = group;
      }
    }
    if (current) batches.push(current);
    return batches;
  }

  function formatReadableScan(rawText) {
    const cleaned = String(rawText || "").replace(/[\r\n]+$/, "");
    let out = "";
    for (let i = 0; i < cleaned.length; i++) {
      const code = cleaned.charCodeAt(i);
      if (code >= 32 && code <= 126) out += cleaned[i];
      else out += `%${code.toString(16).toUpperCase().padStart(2, "0")}`;
    }
    return out;
  }

  global.VoiProtocol = {
    SOH, STX, ETX, ENQ, ACK, NAK,
    REQ_HEADER, RESP_HEADER,
    COMMANDS, PARAMETER_GROUPS,
    frameWriteCommand,
    frameQueryCommand,
    isVoiResponseFrame,
    parseVoiResponse,
    parseParameterAttributes,
    parseDeviceInfo,
    extractDataString,
    splitFormatStrings,
    purgeQueryCommands,
    containsParameterGroup,
    appendParameterGroup,
    splitPayloadIntoBatches,
    formatReadableScan,
  };
})(typeof window !== "undefined" ? window : globalThis);
