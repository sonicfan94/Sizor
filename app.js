(function () {
  "use strict";

  const dropzone = document.getElementById("dropzone");
  const fileInput = document.getElementById("file-input");
  const gallery = document.getElementById("gallery");
  const template = document.getElementById("card-template");

  function gcd(a, b) {
    let x = Math.abs(a);
    let y = Math.abs(b);
    while (y) {
      const t = y;
      y = x % y;
      x = t;
    }
    return x || 1;
  }

  function aspectRatioLabel(w, h) {
    if (!w || !h) return "—";
    const g = gcd(w, h);
    return `${w / g}:${h / g}`;
  }

  function revokeCardUrls(card) {
    const img = card.querySelector(".card-preview");
    if (img && img.src.startsWith("blob:")) {
      URL.revokeObjectURL(img.src);
    }
  }

  function removeCard(card) {
    revokeCardUrls(card);
    card.remove();
  }

  function createErrorCard(name, message) {
    const node = template.content.firstElementChild.cloneNode(true);
    node.classList.add("card-error");
    const previewWrap = node.querySelector(".card-preview-wrap");
    previewWrap.querySelector(".card-preview").remove();
    previewWrap.textContent = message;
    node.querySelector(".card-name").textContent = name;
    const dims = node.querySelector(".card-dims");
    dims.textContent = "";
    node.querySelector(".card-ratio").textContent = "";
    node.querySelector(".card-dpi").textContent = "";
    node.querySelector(".card-remove").addEventListener("click", () => removeCard(node));
    return node;
  }

  function readU16BE(buf, off) {
    return (buf[off] << 8) | buf[off + 1];
  }

  function readU32BE(buf, off) {
    return (
      (buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]
    ) >>> 0;
  }

  function readU16LE(buf, off) {
    return (buf[off + 1] << 8) | buf[off];
  }

  function readU32LE(buf, off) {
    return (
      (buf[off + 3] << 24) | (buf[off + 2] << 16) | (buf[off + 1] << 8) | buf[off]
    ) >>> 0;
  }

  function bytesEq(buf, off, ascii) {
    for (let k = 0; k < ascii.length; k++) {
      if (buf[off + k] !== ascii.charCodeAt(k)) return false;
    }
    return true;
  }

  /** @typedef {{ x: number, y: number, source: string } | null} DpiResult */

  /**
   * @param {Uint8Array} buf
   * @param {number} tiffBase
   * @param {boolean} le
   * @param {number} ifdRel offset of IFD from tiffBase
   */
  function readIfdResolutionTags(buf, tiffBase, le, ifdRel) {
    const readU16 = le ? (o) => readU16LE(buf, o) : (o) => readU16BE(buf, o);
    const readU32 = le ? (o) => readU32LE(buf, o) : (o) => readU32BE(buf, o);

    const ifd = tiffBase + ifdRel;
    if (ifd + 2 > buf.length) {
      return { xRes: null, yRes: null, unit: null, exifPtr: null };
    }

    let xRes = null;
    let yRes = null;
    let unit = null;
    let exifPtr = null;

    const count = readU16(ifd);
    for (let e = 0; e < count; e++) {
      const entry = ifd + 2 + e * 12;
      if (entry + 12 > buf.length) break;

      const tag = readU16(entry);
      const type = readU16(entry + 2);
      const cnt = readU32(entry + 4);
      const valOff = entry + 8;

      if (tag === 296) {
        if (type === 3 && cnt === 1) {
          unit = readU16(valOff);
        }
      } else if (tag === 282 || tag === 283) {
        if (type === 5 && cnt === 1) {
          const ro = tiffBase + readU32(valOff);
          if (ro + 8 <= buf.length) {
            const num = readU32(ro);
            const den = readU32(ro + 4) || 1;
            const v = num / den;
            if (tag === 282) xRes = v;
            else yRes = v;
          }
        }
      } else if (tag === 0x8769) {
        // Exif IFD pointer
        if (type === 4 && cnt === 1) {
          exifPtr = readU32(valOff);
        }
      }
    }

    return { xRes, yRes, unit, exifPtr };
  }

  /**
   * Parse TIFF IFD0 (+ optional Exif sub-IFD). Returns DPI in dots per inch, or null.
   * @param {Uint8Array} buf
   * @param {number} tiffBase
   * @param {boolean} le
   */
  function parseExifIfdDpi(buf, tiffBase, le) {
    const readU32 = le ? (o) => readU32LE(buf, o) : (o) => readU32BE(buf, o);

    const ifd0Offset = readU32(tiffBase + 4);
    const a = readIfdResolutionTags(buf, tiffBase, le, ifd0Offset);
    let xRes = a.xRes;
    let yRes = a.yRes;
    let unit = a.unit;

    if (xRes == null && yRes == null && a.exifPtr != null) {
      const b = readIfdResolutionTags(buf, tiffBase, le, a.exifPtr);
      xRes = xRes ?? b.xRes;
      yRes = yRes ?? b.yRes;
      unit = unit ?? b.unit;
    }

    if (xRes == null && yRes == null) return null;

    const x = xRes != null ? xRes : yRes;
    const y = yRes != null ? yRes : xRes;
    if (x == null || y == null) return null;

    const effUnit = unit != null ? unit : 2;

    if (effUnit === 1) {
      return null;
    }

    let dpiX = x;
    let dpiY = y;
    if (effUnit === 3) {
      dpiX = x * 2.54;
      dpiY = y * 2.54;
    } else if (effUnit !== 2) {
      return null;
    }

    if (!Number.isFinite(dpiX) || !Number.isFinite(dpiY) || dpiX <= 0 || dpiY <= 0) {
      return null;
    }

    return { x: dpiX, y: dpiY, source: "EXIF" };
  }

  /**
   * @param {Uint8Array} buf
   * @param {number} [start=0]
   * @returns {DpiResult}
   */
  function parseTiffExifDpi(buf, start) {
    const base = start | 0;
    if (base + 8 > buf.length) return null;

    let tiffStart = base;
    if (bytesEq(buf, base, "Exif\0\0")) {
      tiffStart = base + 6;
    }

    if (tiffStart + 8 > buf.length) return null;
    const le = buf[tiffStart] === 0x49 && buf[tiffStart + 1] === 0x49;
    const be = buf[tiffStart] === 0x4d && buf[tiffStart + 1] === 0x4d;
    if (!le && !be) return null;

    const readU16 = le ? (o) => readU16LE(buf, o) : (o) => readU16BE(buf, o);
    const magic = readU16(tiffStart + 2);
    if (magic !== 42) return null;

    return parseExifIfdDpi(buf, tiffStart, le);
  }

  /** @param {Uint8Array} buf */
  function parseJpegDpi(buf) {
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;

    let i = 2;
    let exifDpi = null;
    let jfifDpi = null;

    while (i + 4 <= buf.length) {
      if (buf[i] !== 0xff) {
        i++;
        continue;
      }

      let marker = buf[i + 1];
      // Skip fill bytes 0xFF
      if (marker === 0xff) {
        i++;
        continue;
      }

      i += 2;
      if (marker === 0xd9 || marker === 0xda) break;

      if (marker === 0xd0 || (marker >= 0xd1 && marker <= 0xd7) || marker === 0x01) {
        continue;
      }

      if (i + 2 > buf.length) break;
      const segLen = readU16BE(buf, i);
      i += 2;
      if (segLen < 2 || i + segLen - 2 > buf.length) break;

      const dataStart = i;
      const dataLen = segLen - 2;

      if (marker === 0xe1 && dataLen >= 6 && bytesEq(buf, dataStart, "Exif\0\0")) {
        const d = parseTiffExifDpi(buf, dataStart);
        if (d && !exifDpi) exifDpi = d;
      } else if (marker === 0xe0 && dataLen >= 9 && bytesEq(buf, dataStart, "JFIF\0")) {
        const units = buf[dataStart + 7];
        const xd = readU16BE(buf, dataStart + 8);
        const yd = readU16BE(buf, dataStart + 10);
        if (units === 1 && xd > 0 && yd > 0) {
          jfifDpi = { x: xd, y: yd, source: "JFIF" };
        } else if (units === 2 && xd > 0 && yd > 0) {
          jfifDpi = { x: xd * 2.54, y: yd * 2.54, source: "JFIF" };
        }
      }

      i += dataLen;
    }

    return exifDpi || jfifDpi;
  }

  /** @param {Uint8Array} buf */
  function parsePngDpi(buf) {
    if (buf.length < 33) return null;
    if (!bytesEq(buf, 0, "\x89PNG\r\n\x1a\n")) return null;

    let off = 8;
    while (off + 12 <= buf.length) {
      const len = readU32BE(buf, off);
      const t = String.fromCharCode(
        buf[off + 4],
        buf[off + 5],
        buf[off + 6],
        buf[off + 7]
      );
      const dataStart = off + 8;
      if (len > buf.length || dataStart + len > buf.length) break;

      if (t === "pHYs" && len >= 9) {
        const ppmX = readU32BE(buf, dataStart);
        const ppmY = readU32BE(buf, dataStart + 4);
        const unit = buf[dataStart + 8];
        if (unit === 1) {
          const x = ppmX * 0.0254;
          const y = ppmY * 0.0254;
          if (Number.isFinite(x) && Number.isFinite(y) && x > 0 && y > 0) {
            return { x, y, source: "PNG pHYs" };
          }
        }
      }
      off = dataStart + len + 4;
    }
    return null;
  }

  /** @param {Uint8Array} buf */
  function parseWebpDpi(buf) {
    if (buf.length < 12) return null;
    if (!bytesEq(buf, 0, "RIFF") || !bytesEq(buf, 8, "WEBP")) return null;

    let off = 12;
    while (off + 8 <= buf.length) {
      const id = String.fromCharCode(buf[off], buf[off + 1], buf[off + 2], buf[off + 3]);
      const chunkSize = readU32LE(buf, off + 4);
      const dataStart = off + 8;
      if (chunkSize > buf.length || dataStart + chunkSize > buf.length) break;

      if (id === "EXIF" && chunkSize >= 6) {
        const d = parseTiffExifDpi(buf, dataStart);
        if (d) return { ...d, source: "WebP EXIF" };
      }

      const pad = chunkSize & 1;
      off = dataStart + chunkSize + pad;
    }
    return null;
  }

  /**
   * Reads embedded resolution metadata when present.
   * @param {File} file
   * @returns {Promise<DpiResult>}
   */
  async function readEmbeddedDpi(file) {
    const max = Math.min(file.size, 768 * 1024);
    const slice = file.slice(0, max);
    const ab = await slice.arrayBuffer();
    const buf = new Uint8Array(ab);

    if (buf.length >= 8 && bytesEq(buf, 0, "\x89PNG\r\n\x1a\n")) {
      return parsePngDpi(buf);
    }
    if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xd8) {
      return parseJpegDpi(buf);
    }
    if (buf.length >= 12 && bytesEq(buf, 0, "RIFF") && bytesEq(buf, 8, "WEBP")) {
      const fullAb = file.size > max ? await file.arrayBuffer() : ab;
      const fullBuf = file.size > max ? new Uint8Array(fullAb) : buf;
      return parseWebpDpi(fullBuf);
    }

    return null;
  }

  function formatDpi(d) {
    const same = Math.abs(d.x - d.y) < 0.05;
    const fmt = (n) => (Math.abs(n - Math.round(n)) < 0.01 ? String(Math.round(n)) : n.toFixed(1));
    const value = same ? `${fmt(d.x)} DPI` : `${fmt(d.x)} × ${fmt(d.y)} DPI`;
    return value;
  }

  function loadImageDimensions(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();

      const cleanup = () => URL.revokeObjectURL(url);

      img.onload = () => {
        const w = img.naturalWidth;
        const h = img.naturalHeight;
        cleanup();
        if (!w || !h) {
          reject(new Error("Could not read dimensions (zero size)."));
          return;
        }
        resolve({ width: w, height: h, previewUrl: URL.createObjectURL(file) });
      };

      img.onerror = () => {
        cleanup();
        reject(new Error("This file is not a supported image in this browser."));
      };

      img.src = url;
    });
  }

  async function addFile(file) {
    if (!file.type.startsWith("image/") && !file.name.toLowerCase().endsWith(".svg")) {
      gallery.appendChild(
        createErrorCard(file.name, "Not recognized as an image. Try PNG, JPEG, WebP, GIF, or SVG.")
      );
      return;
    }

    let dims;
    let dpi;
    try {
      [dims, dpi] = await Promise.all([loadImageDimensions(file), readEmbeddedDpi(file)]);
    } catch (e) {
      gallery.appendChild(createErrorCard(file.name, e.message || "Could not load image."));
      return;
    }

    const card = template.content.firstElementChild.cloneNode(true);
    const preview = card.querySelector(".card-preview");
    preview.src = dims.previewUrl;
    preview.alt = file.name;

    card.querySelector(".card-name").textContent = file.name;
    card.querySelector(".w").textContent = String(dims.width);
    card.querySelector(".h").textContent = String(dims.height);
    card.querySelector(".card-ratio").textContent =
      `Aspect ratio ${aspectRatioLabel(dims.width, dims.height)} (${(dims.width / dims.height).toFixed(4)}∶1)`;

    const dpiEl = card.querySelector(".card-dpi");
    if (dpi) {
      dpiEl.innerHTML = `<span class="dpi-value">${formatDpi(dpi)}</span> <span class="dpi-source">(${dpi.source})</span>`;
    } else {
      dpiEl.textContent = "No embedded DPI in file (screen pixels only).";
    }

    card.querySelector(".card-remove").addEventListener("click", () => removeCard(card));
    gallery.appendChild(card);
  }

  function handleFiles(fileList) {
    const files = Array.from(fileList || []);
    for (const file of files) {
      void addFile(file);
    }
  }

  dropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropzone.classList.add("drag");
  });

  dropzone.addEventListener("dragleave", () => {
    dropzone.classList.remove("drag");
  });

  dropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropzone.classList.remove("drag");
    handleFiles(e.dataTransfer.files);
  });

  fileInput.addEventListener("change", () => {
    handleFiles(fileInput.files);
    fileInput.value = "";
  });
})();
