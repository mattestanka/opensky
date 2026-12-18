// Zero-token fast pixel diff using raw grim PPM captures.
const { execFile } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { parsePpm } = require("./ocr");

function captureRawPpm(
  { monitor, region, scale = 0.5 },
  signal,
  exec = execFile,
) {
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
        if (!error) return resolve(parsePpm(out));
        if (signal?.aborted) return reject(Error("Cancelled"));
        reject(
          Error(
            error.code === "ENOENT"
              ? "Install grim for visual diff."
              : "grim failed during visual diff.",
          ),
        );
      },
    );
  });
}

function diffImages(
  before,
  after,
  { channelTolerance = 12, originX = 0, originY = 0, scale = 1 } = {},
) {
  if (before.width !== after.width || before.height !== after.height) {
    return {
      resized: true,
      changed: true,
      total_pixels: after.width * after.height,
      changed_pixels: after.width * after.height,
      changed_percent: 100,
      changed_bounds: {
        x: Math.round(originX),
        y: Math.round(originY),
        width: Math.round(after.width / scale),
        height: Math.round(after.height / scale),
      },
    };
  }
  const { width, height } = before;
  const a = before.data;
  const b = after.data;
  const total = width * height;
  let changed = 0;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const k = (row + x) * 4;
      const dr = Math.abs(a[k] - b[k]);
      const dg = Math.abs(a[k + 1] - b[k + 1]);
      const db = Math.abs(a[k + 2] - b[k + 2]);
      if (
        dr > channelTolerance ||
        dg > channelTolerance ||
        db > channelTolerance
      ) {
        changed++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  const percent = total > 0 ? Math.round((changed / total) * 10000) / 100 : 0;
  const inv = 1 / scale;
  const changedBounds =
    changed > 0
      ? {
          x: Math.round(originX + minX * inv),
          y: Math.round(originY + minY * inv),
          width: Math.max(1, Math.round((maxX - minX + 1) * inv)),
          height: Math.max(1, Math.round((maxY - minY + 1) * inv)),
        }
      : null;
  return {
    resized: false,
    changed: changed > 0,
    total_pixels: total,
    changed_pixels: changed,
    changed_percent: percent,
    changed_bounds: changedBounds,
  };
}

class VisualDiff {
  constructor({ exec = execFile } = {}) {
    this.exec = exec;
    this.baselines = new Map();
    this.latestId = null;
  }

  async capture(
    { monitor, region, originX = 0, originY = 0, scale = 0.5 },
    signal,
  ) {
    const image = await captureRawPpm(
      { monitor, region, scale },
      signal,
      this.exec,
    );
    return {
      image,
      monitor: region ? null : monitor,
      region: region || null,
      originX: region ? Math.round(region.x) : originX,
      originY: region ? Math.round(region.y) : originY,
      scale,
      capturedAt: Date.now(),
    };
  }

  async snapshot(options, signal) {
    const t0 = performance.now();
    const cap = await this.capture(options, signal);
    const id = options.baselineId || "diff_" + randomBytes(4).toString("hex");
    this.baselines.set(id, cap);
    this.latestId = id;
    if (this.baselines.size > 8)
      this.baselines.delete(this.baselines.keys().next().value);
    return {
      baseline_id: id,
      width: cap.image.width,
      height: cap.image.height,
      scale: cap.scale,
      capture_ms: +(performance.now() - t0).toFixed(1),
    };
  }

  async compare(
    { baselineId, thresholdPercent = 0.2, channelTolerance = 12 } = {},
    signal,
  ) {
    const id = baselineId || this.latestId;
    const base = id && this.baselines.get(id);
    if (!base)
      throw Error(
        "No visual diff baseline found. Call desktop_diff snapshot first.",
      );
    const t0 = performance.now();
    const after = await this.capture(
      {
        monitor: base.monitor,
        region: base.region,
        originX: base.originX,
        originY: base.originY,
        scale: base.scale,
      },
      signal,
    );
    const diff = diffImages(base.image, after.image, {
      channelTolerance,
      originX: base.originX,
      originY: base.originY,
      scale: base.scale,
    });
    return {
      baseline_id: id,
      ...diff,
      changed: diff.changed_percent >= thresholdPercent,
      threshold_percent: thresholdPercent,
      compare_ms: +(performance.now() - t0).toFixed(1),
    };
  }
}

module.exports = { VisualDiff, diffImages, captureRawPpm };
