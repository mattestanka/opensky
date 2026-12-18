// Build the speech server and fetch its model for the installer. Everything is
// pinned: Git verifies the source commit and the model must match its SHA-256.
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const { join } = require("node:path");
const { model, modelDigest } = require("../app/whisper");
const { compile, folder, digest, os, platform } = require("./native-build");

const source = {
  url: "https://github.com/ggml-org/whisper.cpp",
  // v1.9.6
  commit: "96ec4d9823e9d0211944172da35f9f29134af990",
};
const weights = {
  url:
    "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/" +
    model,
  sha256: modelDigest,
};
const builds =
  platform === "win32"
    ? {
        "whisper-server.exe": ["-DGGML_AVX2=ON"],
        // Some Celeron and Pentium PCs have no AVX. Opensky switches to this
        // copy if the first one stops on an unsupported instruction.
        "whisper-server-compat.exe": [
          "-DGGML_AVX=OFF",
          "-DGGML_AVX2=OFF",
          "-DGGML_BMI2=OFF",
          "-DGGML_FMA=OFF",
          "-DGGML_F16C=OFF",
        ],
      }
    : { "whisper-server": [] };

async function download(output) {
  const file = join(output, model);
  if (fs.existsSync(file) && digest(fs.readFileSync(file)) === weights.sha256)
    return;
  console.log("Downloading " + model);
  const res = await fetch(weights.url);
  if (!res.ok) throw Error("Model download returned " + res.status + ".");
  const data = Buffer.from(await res.arrayBuffer());
  if (digest(data) !== weights.sha256)
    throw Error("The downloaded model does not match its checksum.");
  fs.writeFileSync(file, data);
}

function cudaFlags() {
  const flags = ["-DGGML_CUDA=ON"];
  const arch =
    process.env.OPENSKY_CUDA_ARCH ||
    (() => {
      const res = spawnSync(
        "nvidia-smi",
        ["--query-gpu=compute_cap", "--format=csv,noheader"],
        { encoding: "utf8", timeout: 3000 },
      );
      const raw = (res.stdout || "").trim().split(/\r?\n/)[0]?.trim();
      return raw && /^\d+\.\d+$/.test(raw) ? raw.replace(".", "") : "";
    })();
  if (arch) flags.push("-DCMAKE_CUDA_ARCHITECTURES=" + arch);
  return flags;
}

async function main() {
  const buildLinux =
    platform === "linux" &&
    (process.argv.includes("--linux") ||
      process.argv.includes("--cuda") ||
      process.env.OPENSKY_BUILD_LINUX_WHISPER === "1" ||
      process.env.OPENSKY_WHISPER_CUDA === "1");
  if (!os && !buildLinux) {
    console.log("Speech recognition is packaged on macOS and Windows only.");
    return;
  }
  const useCuda =
    buildLinux &&
    (process.argv.includes("--cuda") ||
      process.env.OPENSKY_WHISPER_CUDA === "1");
  const output = folder("whisper", os || "linux");
  await download(output);
  compile({
    name: useCuda ? "Speech recognition (CUDA)" : "Speech recognition",
    source,
    target: "whisper-server",
    flags: [
      "-DWHISPER_BUILD_IS_DEV=OFF",
      "-DWHISPER_BUILD_TESTS=OFF",
      ...(useCuda ? cudaFlags() : []),
    ],
    builds,
    output,
  });
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
