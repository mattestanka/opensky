// Fast pure-Node local OCR using grim raw PPM + bundled tesseract-wasm.
// Zero Electron dependency, zero API tokens.
const { execFile } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const { gunzipSync } = require("node:zlib");

const IDLE_MS = 120_000;

function parsePpm(buf) {
  if (
    !Buffer.isBuffer(buf) ||
    buf.length < 11 ||
    buf[0] !== 0x50 ||
    buf[1] !== 0x36
  )
    throw Error("Invalid PPM image from grim.");
  let i = 2;
  const tokens = [];
  const isSpace = (b) => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
  while (tokens.length < 3 && i < buf.length) {
    while (i < buf.length && isSpace(buf[i])) i++;
    if (buf[i] === 0x23) {
      while (i < buf.length && buf[i] !== 0x0a) i++;
      continue;
    }
    const start = i;
    while (i < buf.length && !isSpace(buf[i]) && buf[i] !== 0x23) i++;
    tokens.push(buf.subarray(start, i).toString("ascii"));
  }
  if (tokens.length !== 3) throw Error("Malformed PPM header.");
  const width = Number(tokens[0]);
  const height = Number(tokens[1]);
  const maxVal = Number(tokens[2]);
  if (!(width > 0 && height > 0 && maxVal === 255))
    throw Error("Unsupported PPM dimensions.");
  // Exactly one whitespace byte separates maxVal from binary pixel data.
  const offset = i + 1;
  const expected = width * height * 3;
  if (offset + expected > buf.length) throw Error("Truncated PPM image.");
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let p = 0, src = offset, dst = 0; p < width * height; p++) {
    rgba[dst++] = buf[src++];
    rgba[dst++] = buf[src++];
    rgba[dst++] = buf[src++];
    rgba[dst++] = 255;
  }
  return { width, height, data: rgba };
}

function capturePpm({ monitor, region, scale = 1 }, signal, exec = execFile) {
  signal?.throwIfAborted();
  const args = ["-t", "ppm"];
  if (region) {
    args.push(
      "-g",
      `${Math.round(region.x)},${Math.round(region.y)} ${Math.max(1, Math.round(region.width))}x${Math.max(1, Math.round(region.height))}`,
    );
  } else if (monitor) {
    args.push("-o", monitor);
  }
  if (scale && scale !== 1) args.push("-s", String(scale));
  args.push("-");
  return new Promise((resolve, reject) => {
    exec(
      "grim",
      args,
      {
        encoding: "buffer",
        timeout: 15_000,
        maxBuffer: 96 * 1024 * 1024,
        signal,
      },
      (error, out) => {
        if (!error) return resolve(out);
        if (signal?.aborted) return reject(Error("Cancelled"));
        reject(
          Error(
            error.code === "ENOENT"
              ? "Install grim to use local OCR."
              : "grim failed during OCR capture.",
          ),
        );
      },
    );
  });
}

function groupLines(words) {
  const lines = [];
  let current = [];
  for (const word of words) {
    const text = (word.text || "").trim();
    if (text) current.push({ ...word, text });
    if (word.flags & 2) {
      if (current.length) lines.push(current);
      current = [];
    }
  }
  if (current.length) lines.push(current);
  return lines;
}

function boxFromWords(words, originX, originY, scale) {
  const inv = 1 / scale;
  const left = Math.min(...words.map((w) => w.rect.left));
  const top = Math.min(...words.map((w) => w.rect.top));
  const right = Math.max(...words.map((w) => w.rect.right));
  const bottom = Math.max(...words.map((w) => w.rect.bottom));
  const x = Math.round(originX + left * inv);
  const y = Math.round(originY + top * inv);
  const width = Math.max(1, Math.round((right - left) * inv));
  const height = Math.max(1, Math.round((bottom - top) * inv));
  const confidence =
    words.reduce((sum, w) => sum + (w.confidence || 0), 0) / words.length;
  return {
    text: words.map((w) => w.text).join(" "),
    x,
    y,
    width,
    height,
    center_x: Math.round(x + width / 2),
    center_y: Math.round(y + height / 2),
    confidence: Math.round(confidence * 1000) / 1000,
  };
}

function matchQuery(
  lines,
  query,
  {
    caseSensitive = false,
    exact = false,
    originX = 0,
    originY = 0,
    scale = 1,
    maxMatches = 20,
  } = {},
) {
  const norm = (s) => (caseSensitive ? s.trim() : s.trim().toLowerCase());
  const needle = norm(query);
  if (!needle) return [];
  const needleWords = needle.split(/\s+/);
  const matches = [];
  for (const line of lines) {
    // Check contiguous word spans matching the needle word count first.
    if (needleWords.length <= line.length) {
      for (let i = 0; i <= line.length - needleWords.length; i++) {
        const span = line.slice(i, i + needleWords.length);
        const joined = norm(span.map((w) => w.text).join(" "));
        const matched = exact
          ? joined === needle
          : joined === needle || joined.includes(needle);
        if (matched) {
          matches.push(boxFromWords(span, originX, originY, scale));
          if (matches.length >= maxMatches) return matches;
        }
      }
    }
    // Also check full line substring when punctuation splits words differently.
    if (!exact && needleWords.length > 1) {
      const full = norm(line.map((w) => w.text).join(" "));
      if (full.includes(needle)) {
        const box = boxFromWords(line, originX, originY, scale);
        const dup = matches.some(
          (m) =>
            Math.abs(m.center_x - box.center_x) < 4 &&
            Math.abs(m.center_y - box.center_y) < 4,
        );
        if (!dup) {
          matches.push(box);
          if (matches.length >= maxMatches) return matches;
        }
      }
    }
  }
  return matches.sort((a, b) => b.confidence - a.confidence);
}

class LocalOcr {
  constructor({ createEngine, exec = execFile, idleMs = IDLE_MS } = {}) {
    this._createEngine = createEngine ?? LocalOcr.defaultEngine;
    this.exec = exec;
    this.idleMs = idleMs;
    this.engine = null;
    this.loading = null;
    this.idleTimer = null;
    this.queue = Promise.resolve();
  }

  static async defaultEngine() {
    const { createOCREngine, supportsFastBuild } =
      await import("tesseract-wasm");
    const wasm = supportsFastBuild()
      ? "tesseract-core.wasm"
      : "tesseract-core-fallback.wasm";
    const instance = await createOCREngine({
      wasmBinary: readFileSync(
        join(dirname(require.resolve("tesseract-wasm")), wasm),
      ),
    });
    try {
      instance.loadModel(
        gunzipSync(
          readFileSync(
            require.resolve("@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz"),
          ),
        ),
      );
      instance.setVariable("tessedit_pageseg_mode", "11");
      instance.setVariable("user_defined_dpi", "96");
      return instance;
    } catch (error) {
      instance.destroy();
      throw error;
    }
  }

  async _getEngine() {
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (this.engine) return this.engine;
    if (!this.loading) {
      this.loading = this._createEngine().then(
        (inst) => {
          this.engine = inst;
          this.loading = null;
          return inst;
        },
        (err) => {
          this.loading = null;
          throw err;
        },
      );
    }
    return this.loading;
  }

  _scheduleIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.close(), this.idleMs);
    this.idleTimer.unref?.();
  }

  close() {
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const inst = this.engine;
    this.engine = null;
    try {
      inst?.destroy();
    } catch {}
  }

  async recognizeImage(image, signal) {
    const job = async () => {
      signal?.throwIfAborted();
      const inst = await this._getEngine();
      signal?.throwIfAborted();
      try {
        inst.loadImage(image);
        return inst.getTextBoxes("word") || [];
      } finally {
        try {
          inst.clearImage();
        } catch {}
        this._scheduleIdle();
      }
    };
    const result = this.queue.then(job, job);
    this.queue = result.catch(() => {});
    return result;
  }

  async scan({ monitor, region, originX = 0, originY = 0, scale = 1 }, signal) {
    const ppm = await capturePpm({ monitor, region, scale }, signal, this.exec);
    const image = parsePpm(ppm);
    const words = await this.recognizeImage(image, signal);
    const lines = groupLines(words);
    const ox = region ? Math.round(region.x) : originX;
    const oy = region ? Math.round(region.y) : originY;
    return {
      width: image.width,
      height: image.height,
      scale,
      lines,
      boxes: lines.map((line) => boxFromWords(line, ox, oy, scale)),
      originX: ox,
      originY: oy,
    };
  }

  async findText(
    {
      query,
      monitor,
      region,
      originX = 0,
      originY = 0,
      scale = 1,
      caseSensitive = false,
      exact = false,
      maxMatches = 20,
    },
    signal,
  ) {
    const scanned = await this.scan(
      { monitor, region, originX, originY, scale },
      signal,
    );
    const matches = matchQuery(scanned.lines, query, {
      caseSensitive,
      exact,
      originX: scanned.originX,
      originY: scanned.originY,
      scale: scanned.scale,
      maxMatches,
    });
    return {
      query,
      matches,
      total_lines: scanned.boxes.length,
    };
  }
}

module.exports = { LocalOcr, parsePpm, groupLines, matchQuery, boxFromWords };
