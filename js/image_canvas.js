/* VOI Image Extraction & Interactive ROI Canvas Manager (Classic Script) */
(function (global) {
  "use strict";

  const canvases = new Map();

  function detectMime(bytes) {
    if (!bytes || bytes.length < 4) return { mimeType: "image/jpeg", ext: "jpg" };
    if (bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) {
      return { mimeType: "image/jpeg", ext: "jpg" };
    }
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) {
      return { mimeType: "image/png", ext: "png" };
    }
    if (bytes[0] === 0x42 && bytes[1] === 0x4D) {
      return { mimeType: "image/bmp", ext: "bmp" };
    }
    return { mimeType: "image/jpeg", ext: "jpg" };
  }

  /**
   * Locate and extract a complete JPEG, PNG, or BMP payload from a raw IMGGET response buffer.
   */
  function extractImageFromResponse(rawBytes) {
    if (!rawBytes || rawBytes.length < 16) return null;

    // 1. JPEG: SOI (FF D8 FF) ... EOI (FF D9)
    for (let i = 0; i <= rawBytes.length - 5; i++) {
      if (rawBytes[i] === 0xFF && rawBytes[i + 1] === 0xD8 && rawBytes[i + 2] === 0xFF) {
        for (let j = rawBytes.length - 2; j >= i + 3; j--) {
          if (rawBytes[j] === 0xFF && rawBytes[j + 1] === 0xD9) {
            return {
              imageData: rawBytes.slice(i, j + 2),
              mimeType: "image/jpeg",
              ext: "jpg",
            };
          }
        }
        return null; // JPEG started, waiting for EOI
      }
    }

    // 2. PNG: 89 50 4E 47 0D 0A 1A 0A ... 49 45 4E 44 AE 42 60 82
    for (let i = 0; i <= rawBytes.length - 16; i++) {
      if (
        rawBytes[i] === 0x89 && rawBytes[i + 1] === 0x50 &&
        rawBytes[i + 2] === 0x4E && rawBytes[i + 3] === 0x47 &&
        rawBytes[i + 4] === 0x0D && rawBytes[i + 5] === 0x0A &&
        rawBytes[i + 6] === 0x1A && rawBytes[i + 7] === 0x0A
      ) {
        for (let j = rawBytes.length - 8; j >= i + 8; j--) {
          if (
            rawBytes[j] === 0x49 && rawBytes[j + 1] === 0x45 &&
            rawBytes[j + 2] === 0x4E && rawBytes[j + 3] === 0x44 &&
            rawBytes[j + 4] === 0xAE && rawBytes[j + 5] === 0x42 &&
            rawBytes[j + 6] === 0x60 && rawBytes[j + 7] === 0x82
          ) {
            return {
              imageData: rawBytes.slice(i, j + 8),
              mimeType: "image/png",
              ext: "png",
            };
          }
        }
        return null;
      }
    }

    // 3. BMP: 'B' 'M' + 4-byte little-endian file size at offset +2
    for (let i = 0; i <= rawBytes.length - 54; i++) {
      if (rawBytes[i] === 0x42 && rawBytes[i + 1] === 0x4D) {
        const bfSize =
          rawBytes[i + 2] |
          (rawBytes[i + 3] << 8) |
          (rawBytes[i + 4] << 16) |
          ((rawBytes[i + 5] << 24) >>> 0);
        if (bfSize >= 54 && bfSize < 16 * 1024 * 1024 && i + bfSize <= rawBytes.length) {
          return {
            imageData: rawBytes.slice(i, i + bfSize),
            mimeType: "image/bmp",
            ext: "bmp",
          };
        }
      }
    }

    return null;
  }

  function hexPreview(bytes, maxLen = 32) {
    if (!bytes || !bytes.length) return "";
    return Array.from(bytes.slice(0, maxLen))
      .map((b) => b.toString(16).toUpperCase().padStart(2, "0"))
      .join(" ");
  }

  function initCanvas(canvasOrId, options = {}) {
    const canvas = typeof canvasOrId === "string" ? document.getElementById(canvasOrId) : canvasOrId;
    if (!canvas) return null;
    const id = canvas.id || `canvas_${Math.random().toString(36).slice(2, 8)}`;
    disposeCanvas(id);

    const ctx = canvas.getContext("2d");
    const rect = {
      x: options.x ?? 0,
      y: options.y ?? 0,
      width: options.width ?? canvas.width,
      height: options.height ?? canvas.height,
      dragging: false,
      resizing: false,
      resizingEdge: null,
      resizeMargin: 12,
    };

    const st = {
      id,
      canvas,
      ctx,
      image: null,
      objectUrl: null,
      showOverlay: Boolean(options.showOverlay),
      interactive: Boolean(options.interactive),
      placeholderText: options.placeholderText || "",
      overlayLabels: options.overlayLabels || null,
      onUpdate: options.onUpdate || null,
      onCommit: options.onCommit || null,
      rect,
      previousRect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      dragOffsetX: 0,
      dragOffsetY: 0,
      handlers: null,
    };

    canvases.set(id, st);
    if (st.interactive) setupEvents(st);
    draw(st);
    return st;
  }

  function disposeCanvas(id) {
    const st = canvases.get(id);
    if (!st) return;
    if (st.handlers && st.canvas) {
      st.canvas.removeEventListener("pointerdown", st.handlers.pointerdown);
      st.canvas.removeEventListener("pointermove", st.handlers.pointermove);
      st.canvas.removeEventListener("pointerup", st.handlers.pointerup);
      st.canvas.removeEventListener("pointercancel", st.handlers.pointerup);
      st.canvas.removeEventListener("pointerleave", st.handlers.pointerup);
    }
    if (st.objectUrl) {
      try { URL.revokeObjectURL(st.objectUrl); } catch (_) {}
      st.objectUrl = null;
    }
    canvases.delete(id);
  }

  function setImageFromBytes(id, byteArray) {
    const st = canvases.get(id);
    if (!st) return;
    if (st.objectUrl) {
      try { URL.revokeObjectURL(st.objectUrl); } catch (_) {}
      st.objectUrl = null;
    }
    if (!byteArray || byteArray.length === 0) {
      st.image = null;
      draw(st);
      return;
    }
    const u8 = byteArray instanceof Uint8Array ? byteArray : new Uint8Array(byteArray);
    const { mimeType } = detectMime(u8);
    const blob = new Blob([u8], { type: mimeType });
    const url = URL.createObjectURL(blob);
    st.objectUrl = url;
    const img = new Image();
    img.onload = () => {
      if (canvases.get(id) !== st) return;
      st.image = img;
      draw(st);
    };
    img.onerror = () => {
      if (canvases.get(id) !== st) return;
      st.image = null;
      draw(st);
    };
    img.src = url;
  }

  function setImageFromFile(id, file) {
    return new Promise((resolve, reject) => {
      const st = canvases.get(id);
      if (!st || !file) return reject(new Error("Canvas or file missing"));
      const reader = new FileReader();
      reader.onload = () => {
        const bytes = new Uint8Array(reader.result);
        setImageFromBytes(id, bytes);
        resolve(bytes);
      };
      reader.onerror = () => reject(reader.error || new Error("Failed reading file"));
      reader.readAsArrayBuffer(file);
    });
  }

  function clearImage(id) {
    setImageFromBytes(id, null);
  }

  function setShowOverlay(id, show) {
    const st = canvases.get(id);
    if (!st) return;
    st.showOverlay = Boolean(show);
    draw(st);
  }

  function setRectangleSize(id, x, y, width, height, triggerCommit = false) {
    const st = canvases.get(id);
    if (!st) return;
    const c = st.canvas;
    const nx = Math.max(0, Math.min(c.width - 10, x));
    const ny = Math.max(0, Math.min(c.height - 10, y));
    const nw = Math.max(10, Math.min(c.width - nx, width));
    const nh = Math.max(10, Math.min(c.height - ny, height));
    st.rect.x = nx;
    st.rect.y = ny;
    st.rect.width = nw;
    st.rect.height = nh;
    st.previousRect = { x: nx, y: ny, width: nw, height: nh };
    draw(st);
    if (triggerCommit && st.onCommit) {
      st.onCommit(nx, ny, nw, nh);
    }
  }

  function draw(st) {
    const { ctx, canvas, image, rect, placeholderText, showOverlay, overlayLabels } = st;
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    // Background
    ctx.fillStyle = "#0f172a";
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    if (image) {
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    } else {
      // Subtle grid when no image is loaded
      ctx.strokeStyle = "rgba(148, 163, 184, 0.14)";
      ctx.lineWidth = 1;
      for (let gx = canvas.width / 10; gx < canvas.width; gx += canvas.width / 10) {
        ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, canvas.height); ctx.stroke();
      }
      for (let gy = canvas.height / 10; gy < canvas.height; gy += canvas.height / 10) {
        ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(canvas.width, gy); ctx.stroke();
      }
      if (placeholderText) {
        ctx.fillStyle = "rgba(226, 232, 240, 0.72)";
        ctx.font = "14px system-ui, -apple-system, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(placeholderText, canvas.width / 2, canvas.height / 2);
      }
    }

    if (showOverlay) {
      // Dim area outside the ROI rectangle
      ctx.save();
      ctx.fillStyle = "rgba(0, 0, 0, 0.48)";
      ctx.beginPath();
      ctx.rect(0, 0, canvas.width, canvas.height);
      ctx.rect(rect.x, rect.y, rect.width, rect.height);
      ctx.fill("evenodd");
      ctx.restore();

      // ROI border + corner handles
      ctx.strokeStyle = "#22c55e";
      ctx.lineWidth = 2.5;
      ctx.strokeRect(rect.x, rect.y, rect.width, rect.height);

      const hs = 8;
      ctx.fillStyle = "#22c55e";
      const corners = [
        [rect.x, rect.y],
        [rect.x + rect.width, rect.y],
        [rect.x, rect.y + rect.height],
        [rect.x + rect.width, rect.y + rect.height],
      ];
      for (const [cx, cy] of corners) {
        ctx.fillRect(cx - hs / 2, cy - hs / 2, hs, hs);
      }

      drawAxes(ctx, canvas);
      if (overlayLabels) drawOverlayLabels(ctx, rect, overlayLabels);
    }

    if (st.onUpdate) {
      st.onUpdate(rect.x, rect.y, rect.width, rect.height);
    }
  }

  function drawOverlayLabels(ctx, rect, labels) {
    ctx.fillStyle = "#f87171";
    ctx.font = "bold 13px system-ui, sans-serif";
    ctx.textBaseline = "middle";
    ctx.textAlign = "center";
    if (labels.top) {
      const ty = rect.y > 22 ? rect.y - 12 : rect.y + 14;
      ctx.fillText(labels.top, rect.x + rect.width / 2, ty);
    }
    if (labels.bottom) {
      const by = rect.y + rect.height < ctx.canvas.height - 24 ? rect.y + rect.height + 14 : rect.y + rect.height - 14;
      ctx.fillText(labels.bottom, rect.x + rect.width / 2, by);
    }
  }

  function drawAxes(ctx, canvas) {
    const margin = 10;
    const arrowLength = 10;
    ctx.strokeStyle = "rgba(255,255,255,0.75)";
    ctx.lineWidth = 1.5;
    ctx.fillStyle = "rgba(255,255,255,0.8)";
    ctx.font = "12px system-ui, sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    ctx.fillText("0%", margin + 5, margin + 14);

    const xEnd = canvas.width - 26;
    ctx.beginPath(); ctx.moveTo(margin, margin); ctx.lineTo(xEnd, margin); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(xEnd, margin); ctx.lineTo(xEnd - arrowLength, margin - 4); ctx.lineTo(xEnd - arrowLength, margin + 4); ctx.closePath(); ctx.fill();
    ctx.textAlign = "center";
    ctx.fillText("100%", xEnd - 18, margin + 15);

    const yEnd = canvas.height - 24;
    ctx.beginPath(); ctx.moveTo(margin, margin); ctx.lineTo(margin, yEnd); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(margin, yEnd); ctx.lineTo(margin - 4, yEnd - arrowLength); ctx.lineTo(margin + 4, yEnd - arrowLength); ctx.closePath(); ctx.fill();
    ctx.fillText("100%", margin + 22, yEnd - 12);
  }

  function setupEvents(st) {
    const canvas = st.canvas;
    canvas.style.touchAction = "none";

    function getPos(e) {
      const bounds = canvas.getBoundingClientRect();
      return {
        x: (e.clientX - bounds.left) * (canvas.width / bounds.width),
        y: (e.clientY - bounds.top) * (canvas.height / bounds.height),
      };
    }

    function finalize() {
      const r = st.rect;
      if (!r.dragging && !r.resizing) return;
      r.dragging = false;
      r.resizing = false;
      r.resizingEdge = null;
      const changed =
        st.previousRect.x !== r.x ||
        st.previousRect.y !== r.y ||
        st.previousRect.width !== r.width ||
        st.previousRect.height !== r.height;
      if (changed) {
        st.previousRect = { x: r.x, y: r.y, width: r.width, height: r.height };
        if (st.onCommit) st.onCommit(r.x, r.y, r.width, r.height);
      }
    }

    const pointerdown = (e) => {
      if (!st.showOverlay) return;
      const { x, y } = getPos(e);
      const r = st.rect;
      const edge = getResizingEdge(st, x, y);
      if (edge) {
        r.resizing = true;
        r.resizingEdge = edge;
        try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
        return;
      }
      if (x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height) {
        r.dragging = true;
        st.dragOffsetX = x - r.x;
        st.dragOffsetY = y - r.y;
        try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
      }
    };

    const pointermove = (e) => {
      if (!st.showOverlay) {
        canvas.style.cursor = "default";
        return;
      }
      const { x, y } = getPos(e);
      const r = st.rect;
      if (r.resizing) {
        canvas.style.cursor = getCursorType(r.resizingEdge);
        resizeRectangle(st, x, y);
        draw(st);
      } else if (r.dragging) {
        canvas.style.cursor = "move";
        r.x = Math.max(0, Math.min(canvas.width - r.width, x - st.dragOffsetX));
        r.y = Math.max(0, Math.min(canvas.height - r.height, y - st.dragOffsetY));
        draw(st);
      } else {
        const edge = getResizingEdge(st, x, y);
        canvas.style.cursor = edge
          ? getCursorType(edge)
          : (x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height ? "move" : "default");
      }
    };

    const pointerup = finalize;
    canvas.addEventListener("pointerdown", pointerdown);
    canvas.addEventListener("pointermove", pointermove);
    canvas.addEventListener("pointerup", pointerup);
    canvas.addEventListener("pointercancel", pointerup);
    canvas.addEventListener("pointerleave", pointerup);
    st.handlers = { pointerdown, pointermove, pointerup };
  }

  function getResizingEdge(st, x, y) {
    const r = st.rect;
    const m = r.resizeMargin;
    const inH = x >= r.x - m && x <= r.x + r.width + m;
    const inV = y >= r.y - m && y <= r.y + r.height + m;
    const nearL = x >= r.x - m && x <= r.x + m && inV;
    const nearR = x >= r.x + r.width - m && x <= r.x + r.width + m && inV;
    const nearT = y >= r.y - m && y <= r.y + m && inH;
    const nearB = y >= r.y + r.height - m && y <= r.y + r.height + m && inH;
    if (nearL && nearT) return "topleft";
    if (nearR && nearT) return "topright";
    if (nearR && nearB) return "bottomright";
    if (nearL && nearB) return "bottomleft";
    if (nearL) return "left";
    if (nearR) return "right";
    if (nearT) return "top";
    if (nearB) return "bottom";
    return null;
  }

  function getCursorType(edge) {
    switch (edge) {
      case "left": case "right": return "ew-resize";
      case "top": case "bottom": return "ns-resize";
      case "topleft": case "bottomright": return "nwse-resize";
      case "topright": case "bottomleft": return "nesw-resize";
      default: return "default";
    }
  }

  function resizeRectangle(st, x, y) {
    const r = st.rect;
    const c = st.canvas;
    const minSize = 20;
    const adjust = (edge) => {
      if (edge === "left") {
        const nx = Math.max(0, Math.min(r.x + r.width - minSize, x));
        const nw = r.x + r.width - nx;
        if (nw >= minSize) { r.width = nw; r.x = nx; }
      }
      if (edge === "right") r.width = Math.max(minSize, Math.min(x - r.x, c.width - r.x));
      if (edge === "top") {
        const ny = Math.max(0, Math.min(r.y + r.height - minSize, y));
        const nh = r.y + r.height - ny;
        if (nh >= minSize) { r.height = nh; r.y = ny; }
      }
      if (edge === "bottom") r.height = Math.max(minSize, Math.min(y - r.y, c.height - r.y));
    };
    switch (r.resizingEdge) {
      case "left": adjust("left"); break;
      case "right": adjust("right"); break;
      case "top": adjust("top"); break;
      case "bottom": adjust("bottom"); break;
      case "topleft": adjust("top"); adjust("left"); break;
      case "topright": adjust("top"); adjust("right"); break;
      case "bottomleft": adjust("bottom"); adjust("left"); break;
      case "bottomright": adjust("bottom"); adjust("right"); break;
    }
  }

  global.VoiImageCanvas = {
    extractImageFromResponse,
    detectMime,
    hexPreview,
    initCanvas,
    disposeCanvas,
    setImageFromBytes,
    setImageFromFile,
    clearImage,
    setShowOverlay,
    setRectangleSize,
  };
})(typeof window !== "undefined" ? window : globalThis);
