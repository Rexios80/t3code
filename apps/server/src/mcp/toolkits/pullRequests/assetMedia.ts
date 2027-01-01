import * as NodeZlib from "node:zlib";

import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const MAX_ASSET_PATHS = 16;
const MAX_PNG_DIMENSION = 16_384;
const MAX_PNG_PIXELS = 25_000_000;
const MAX_STITCH_TOTAL_PIXELS = 50_000_000;
const MAX_PNG_DECOMPRESSED_BYTES = 100 * 1024 * 1024;
const MAX_STITCH_INPUT_BYTES = 50 * 1024 * 1024;
const HEIF_BRANDS = new Set([
  "heic",
  "heix",
  "hevc",
  "hevx",
  "mif1",
  "msf1",
  "heim",
  "heis",
  "hevm",
  "hevs",
]);
const MAX_TOOL_OUTPUT_BYTES = 16 * 1024;
const BG_R = 24;
const BG_G = 24;
const BG_B = 27;
const FG_R = 244;
const FG_G = 244;
const FG_B = 245;

const DEFAULT_STITCH_MAX_WIDTH = 1200;
const DEFAULT_STITCH_GAP = 16;
const DEFAULT_VIDEO_FPS = 30;
const FFMPEG_TIMEOUT = Duration.seconds(120);
const IMAGE_CONVERT_TIMEOUT = Duration.seconds(30);
const STITCH_IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".bmp",
  ".tif",
  ".tiff",
  ".heic",
]);
const VIDEO_EXTENSIONS = new Set([".mov", ".mp4", ".webm"]);
// Omit `image2` so ffmpeg cannot expand `%` sequence patterns; real raster inputs probe via pipe/gif demuxers.
const FFMPEG_IMAGE_FORMAT_WHITELIST = "png_pipe,jpeg_pipe,webp_pipe,bmp_pipe,tiff_pipe,gif";
const FFMPEG_VIDEO_FORMAT_WHITELIST = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm";
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;

interface RgbImage {
  readonly width: number;
  readonly height: number;
  readonly rgb: Uint8Array;
}

interface StitchAssetOptions {
  readonly labels?: ReadonlyArray<string> | undefined;
  readonly name?: string | undefined;
  readonly maxWidth?: number | undefined;
  readonly gap?: number | undefined;
}

interface PrepareAssetsInput {
  readonly cwd: string;
  readonly paths: ReadonlyArray<string>;
  readonly displayPaths?: ReadonlyArray<string> | undefined;
  readonly stitch?: StitchAssetOptions | undefined;
  readonly trimStartSec?: number | undefined;
  readonly trimEndSec?: number | undefined;
  readonly normalizeVideo?: boolean | undefined;
  readonly fps?: number | undefined;
}

interface PreparedAssets {
  readonly uploadPaths: ReadonlyArray<string>;
  readonly displayPaths: ReadonlyArray<string>;
  readonly note?: string | undefined;
}

class AssetMediaError extends Schema.TaggedError<AssetMediaError>()("AssetMediaError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

// Crisp 5-wide ASCII bitmap font: 7 rows cap height, optional 2 extra rows for lowercase descenders.
const FONT_5X9: Readonly<Record<string, ReadonlyArray<string>>> = {
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
  "!": ["00100", "00100", "00100", "00100", "00100", "00000", "00100"],
  '"': ["01010", "01010", "00000", "00000", "00000", "00000", "00000"],
  "#": ["01010", "11111", "01010", "01010", "11111", "01010", "00000"],
  "%": ["11001", "11010", "00100", "01000", "10110", "00110", "00000"],
  "&": ["01100", "10010", "01100", "10101", "10010", "01101", "00000"],
  "'": ["00100", "00100", "00000", "00000", "00000", "00000", "00000"],
  "(": ["00010", "00100", "01000", "01000", "01000", "00100", "00010"],
  ")": ["01000", "00100", "00010", "00010", "00010", "00100", "01000"],
  "+": ["00000", "00100", "00100", "11111", "00100", "00100", "00000"],
  ",": ["00000", "00000", "00000", "00000", "00000", "00100", "00100", "01000"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  ".": ["00000", "00000", "00000", "00000", "00000", "01100", "01100"],
  "/": ["00001", "00010", "00100", "01000", "10000", "00000", "00000"],
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["01110", "10000", "11110", "10001", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
  ":": ["00000", "01100", "01100", "00000", "01100", "01100", "00000"],
  ";": ["00000", "00100", "00100", "00000", "00100", "00100", "01000"],
  "=": ["00000", "00000", "11111", "00000", "11111", "00000", "00000"],
  ">": ["10000", "01000", "00100", "00010", "00100", "01000", "10000"],
  "?": ["01110", "10001", "00010", "00100", "00100", "00000", "00100"],
  "@": ["01110", "10001", "10111", "10101", "10111", "10000", "01110"],
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  C: ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
  D: ["11100", "10010", "10001", "10001", "10001", "10010", "11100"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  G: ["01110", "10001", "10000", "10111", "10001", "10001", "01110"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  J: ["00111", "00010", "00010", "00010", "10010", "10010", "01100"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  Q: ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  V: ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
  W: ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
  X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  Z: ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
  "[": ["01110", "01000", "01000", "01000", "01000", "01000", "01110"],
  "\\": ["10000", "01000", "00100", "00010", "00001", "00000", "00000"],
  "]": ["01110", "00010", "00010", "00010", "00010", "00010", "01110"],
  _: ["00000", "00000", "00000", "00000", "00000", "00000", "11111"],
  a: ["00000", "00000", "01110", "00001", "01111", "10001", "01111"],
  b: ["10000", "10000", "11110", "10001", "10001", "10001", "11110"],
  c: ["00000", "00000", "01110", "10001", "10000", "10001", "01110"],
  d: ["00001", "00001", "01111", "10001", "10001", "10001", "01111"],
  e: ["00000", "00000", "01110", "10001", "11111", "10000", "01110"],
  f: ["00110", "01001", "01000", "11100", "01000", "01000", "01000"],
  g: ["00000", "00000", "01111", "10001", "10001", "01111", "00001", "10001", "01110"],
  h: ["10000", "10000", "11110", "10001", "10001", "10001", "10001"],
  i: ["00100", "00000", "01100", "00100", "00100", "00100", "01110"],
  j: ["00010", "00000", "00110", "00010", "00010", "00010", "00010", "10010", "01100"],
  k: ["10000", "10000", "10010", "10100", "11000", "10100", "10010"],
  l: ["01100", "00100", "00100", "00100", "00100", "00100", "01110"],
  m: ["00000", "00000", "11010", "10101", "10101", "10101", "10001"],
  n: ["00000", "00000", "11110", "10001", "10001", "10001", "10001"],
  o: ["00000", "00000", "01110", "10001", "10001", "10001", "01110"],
  p: ["00000", "00000", "11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  q: ["00000", "00000", "01111", "10001", "10001", "01111", "00001", "00001", "00001"],
  r: ["00000", "00000", "10110", "11001", "10000", "10000", "10000"],
  s: ["00000", "00000", "01111", "10000", "01110", "00001", "11110"],
  t: ["01000", "01000", "11100", "01000", "01000", "01001", "00110"],
  u: ["00000", "00000", "10001", "10001", "10001", "10011", "01101"],
  v: ["00000", "00000", "10001", "10001", "10001", "01010", "00100"],
  w: ["00000", "00000", "10001", "10101", "10101", "10101", "01010"],
  x: ["00000", "00000", "10001", "01010", "00100", "01010", "10001"],
  y: ["00000", "00000", "10001", "10001", "10001", "01111", "00001", "10001", "01110"],
  z: ["00000", "00000", "11111", "00010", "00100", "01000", "11111"],
  "|": ["00100", "00100", "00100", "00100", "00100", "00100", "00100"],
};

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

function writeUint32BE(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = (value >>> 24) & 0xff;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
}

function hasPngSignature(bytes: Uint8Array): boolean {
  if (bytes.length < PNG_SIGNATURE.length) return false;
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function compositeOverBg(r: number, g: number, b: number, alpha: number): [number, number, number] {
  if (alpha === 255) return [r, g, b];
  const inv = 255 - alpha;
  return [
    Math.floor((r * alpha + BG_R * inv) / 255),
    Math.floor((g * alpha + BG_G * inv) / 255),
    Math.floor((b * alpha + BG_B * inv) / 255),
  ];
}

type PngDecodeOutcome =
  | { readonly ok: true; readonly image: RgbImage }
  | { readonly ok: false; readonly transcodeRecommended: boolean; readonly detail: string };

export function decodePngRgb(bytes: Uint8Array, label = "image"): PngDecodeOutcome {
  if (!hasPngSignature(bytes)) {
    return { ok: false, transcodeRecommended: true, detail: `Not a PNG file: ${label}` };
  }

  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let compression = 0;
  let filterMethod = 0;
  let interlace = 0;
  let sawIhdr = false;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatChunks: Array<Uint8Array> = [];

  while (pos < bytes.length) {
    if (pos + 12 > bytes.length) {
      return { ok: false, transcodeRecommended: false, detail: `Truncated PNG chunk in ${label}` };
    }
    const length = readUint32BE(bytes, pos);
    if (pos + 12 + length > bytes.length) {
      return { ok: false, transcodeRecommended: false, detail: `Truncated PNG chunk in ${label}` };
    }
    const type = String.fromCharCode(
      bytes[pos + 4]!,
      bytes[pos + 5]!,
      bytes[pos + 6]!,
      bytes[pos + 7]!,
    );
    const chunk = bytes.subarray(pos + 8, pos + 8 + length);
    pos += 12 + length;

    if (type === "IHDR") {
      if (length !== 13) {
        return { ok: false, transcodeRecommended: false, detail: `Invalid IHDR chunk in ${label}` };
      }
      sawIhdr = true;
      width = readUint32BE(chunk, 0);
      height = readUint32BE(chunk, 4);
      bitDepth = chunk[8]!;
      colorType = chunk[9]!;
      compression = chunk[10]!;
      filterMethod = chunk[11]!;
      interlace = chunk[12]!;
    } else if (type === "PLTE") {
      palette = chunk;
    } else if (type === "tRNS") {
      trns = chunk;
    } else if (type === "IDAT") {
      idatChunks.push(chunk);
    } else if (type === "IEND") {
      break;
    }
  }

  if (
    !sawIhdr ||
    width <= 0 ||
    height <= 0 ||
    width > MAX_PNG_DIMENSION ||
    height > MAX_PNG_DIMENSION ||
    width * height > MAX_PNG_PIXELS
  ) {
    return {
      ok: false,
      transcodeRecommended: false,
      detail: `Unsupported PNG dimensions (${width}x${height}) in ${label}`,
    };
  }
  if (compression !== 0 || filterMethod !== 0) {
    return {
      ok: false,
      transcodeRecommended: false,
      detail: `Unsupported PNG compression or filter method in ${label}`,
    };
  }
  if (interlace !== 0) {
    return {
      ok: false,
      transcodeRecommended: true,
      detail: `Interlaced PNG requires transcoding: ${label}`,
    };
  }

  const samplesPerPixel =
    colorType === 0
      ? 1
      : colorType === 2
        ? 3
        : colorType === 3
          ? 1
          : colorType === 4
            ? 2
            : colorType === 6
              ? 4
              : 0;
  const supportedDepth =
    colorType === 3
      ? bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8
      : bitDepth === 8 || bitDepth === 16;

  if (samplesPerPixel === 0 || !supportedDepth) {
    return {
      ok: false,
      transcodeRecommended: true,
      detail: `Unsupported PNG format (bitDepth=${bitDepth}, colorType=${colorType}) in ${label}`,
    };
  }
  if (colorType === 3 && (palette === null || palette.length < 3 || palette.length % 3 !== 0)) {
    return {
      ok: false,
      transcodeRecommended: false,
      detail: `Indexed PNG is missing a valid PLTE chunk: ${label}`,
    };
  }

  const bpp = Math.max(1, Math.ceil((samplesPerPixel * bitDepth) / 8));
  const stride = Math.ceil((width * samplesPerPixel * bitDepth) / 8);
  const expectedBytes = height * (stride + 1);
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes > MAX_PNG_DECOMPRESSED_BYTES) {
    return {
      ok: false,
      transcodeRecommended: false,
      detail: `Decompressed PNG size (${expectedBytes} bytes) exceeds the maximum supported size in ${label}`,
    };
  }

  let raw: Buffer;
  try {
    raw = NodeZlib.inflateSync(Buffer.concat(idatChunks), { maxOutputLength: expectedBytes });
  } catch (error) {
    return {
      ok: false,
      transcodeRecommended: false,
      detail: `Could not decompress PNG data in ${label}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (raw.length !== expectedBytes) {
    return {
      ok: false,
      transcodeRecommended: false,
      detail: `Unexpected decompressed PNG size in ${label}`,
    };
  }

  const rgb = new Uint8Array(width * height * 3);
  let prev = new Uint8Array(stride);
  let row = new Uint8Array(stride);
  const is16Bit = bitDepth === 16;
  const transparentGray =
    colorType === 0 && trns !== null && trns.length >= 2 ? readUint16BE(trns, 0) : -1;
  const transparentRgb =
    colorType === 2 && trns !== null && trns.length >= 6
      ? ([readUint16BE(trns, 0), readUint16BE(trns, 2), readUint16BE(trns, 4)] as const)
      : null;

  let src = 0;
  for (let y = 0; y < height; y += 1) {
    const flt = raw[src]!;
    src += 1;
    row.set(raw.subarray(src, src + stride));
    src += stride;

    if (flt === 1) {
      for (let i = bpp; i < stride; i += 1) {
        row[i] = (row[i]! + row[i - bpp]!) & 0xff;
      }
    } else if (flt === 2) {
      for (let i = 0; i < stride; i += 1) {
        row[i] = (row[i]! + prev[i]!) & 0xff;
      }
    } else if (flt === 3) {
      for (let i = 0; i < stride; i += 1) {
        const left = i >= bpp ? row[i - bpp]! : 0;
        row[i] = (row[i]! + ((left + prev[i]!) >>> 1)) & 0xff;
      }
    } else if (flt === 4) {
      for (let i = 0; i < stride; i += 1) {
        const a = i >= bpp ? row[i - bpp]! : 0;
        const b = prev[i]!;
        const c = i >= bpp ? prev[i - bpp]! : 0;
        row[i] = (row[i]! + paethPredictor(a, b, c)) & 0xff;
      }
    } else if (flt !== 0) {
      return {
        ok: false,
        transcodeRecommended: false,
        detail: `Unknown PNG filter type ${flt} in ${label}`,
      };
    }

    const dstRow = y * width * 3;
    const step = is16Bit ? 2 : 1;
    if (colorType === 2) {
      for (let x = 0; x < width; x += 1) {
        const si = x * 3 * step;
        const di = dstRow + x * 3;
        const rSample = is16Bit ? readUint16BE(row, si) : row[si]!;
        const gSample = is16Bit ? readUint16BE(row, si + 2) : row[si + 1]!;
        const bSample = is16Bit ? readUint16BE(row, si + 4) : row[si + 2]!;
        if (
          transparentRgb !== null &&
          rSample === transparentRgb[0] &&
          gSample === transparentRgb[1] &&
          bSample === transparentRgb[2]
        ) {
          rgb[di] = BG_R;
          rgb[di + 1] = BG_G;
          rgb[di + 2] = BG_B;
        } else {
          rgb[di] = row[si]!;
          rgb[di + 1] = row[si + step]!;
          rgb[di + 2] = row[si + step * 2]!;
        }
      }
    } else if (colorType === 6) {
      for (let x = 0; x < width; x += 1) {
        const si = x * 4 * step;
        const di = dstRow + x * 3;
        const [r, g, b] = compositeOverBg(
          row[si]!,
          row[si + step]!,
          row[si + step * 2]!,
          row[si + step * 3]!,
        );
        rgb[di] = r;
        rgb[di + 1] = g;
        rgb[di + 2] = b;
      }
    } else if (colorType === 0) {
      for (let x = 0; x < width; x += 1) {
        const si = x * step;
        const sample = is16Bit ? readUint16BE(row, si) : row[si]!;
        const di = dstRow + x * 3;
        if (sample === transparentGray) {
          rgb[di] = BG_R;
          rgb[di + 1] = BG_G;
          rgb[di + 2] = BG_B;
        } else {
          const gray = row[si]!;
          rgb[di] = gray;
          rgb[di + 1] = gray;
          rgb[di + 2] = gray;
        }
      }
    } else if (colorType === 4) {
      for (let x = 0; x < width; x += 1) {
        const si = x * 2 * step;
        const gray = row[si]!;
        const alpha = row[si + step]!;
        const di = dstRow + x * 3;
        const [r, g, b] = compositeOverBg(gray, gray, gray, alpha);
        rgb[di] = r;
        rgb[di + 1] = g;
        rgb[di + 2] = b;
      }
    } else if (colorType === 3 && palette !== null) {
      const mask = (1 << bitDepth) - 1;
      const pixelsPerByte = 8 / bitDepth;
      const paletteCount = palette.length / 3;
      for (let x = 0; x < width; x += 1) {
        const byteIdx = Math.floor(x / pixelsPerByte);
        const shift = 8 - bitDepth - (x % pixelsPerByte) * bitDepth;
        const idx = (row[byteIdx]! >>> shift) & mask;
        const pi = Math.min(idx, paletteCount - 1) * 3;
        const alpha = trns !== null && idx < trns.length ? trns[idx]! : 255;
        const [r, g, b] = compositeOverBg(palette[pi]!, palette[pi + 1]!, palette[pi + 2]!, alpha);
        const di = dstRow + x * 3;
        rgb[di] = r;
        rgb[di + 1] = g;
        rgb[di + 2] = b;
      }
    }

    const tmp = prev;
    prev = row;
    row = tmp;
  }

  return { ok: true, image: { width, height, rgb } };
}

function makePngChunk(type: string, payload: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + payload.length);
  writeUint32BE(chunk, 0, payload.length);
  chunk[4] = type.charCodeAt(0);
  chunk[5] = type.charCodeAt(1);
  chunk[6] = type.charCodeAt(2);
  chunk[7] = type.charCodeAt(3);
  chunk.set(payload, 8);
  writeUint32BE(chunk, 8 + payload.length, NodeZlib.crc32(chunk.subarray(4, 8 + payload.length)));
  return chunk;
}

export function encodePngRgb(image: RgbImage): Uint8Array {
  const { width, height, rgb } = image;
  const stride = width * 3;
  const raw = new Uint8Array(height * (stride + 1));

  // Sub filter (type 1) compresses UI screenshots ~2x smaller than uncompressed filter 0.
  for (let y = 0; y < height; y += 1) {
    const srcRow = y * stride;
    const dstRow = y * (stride + 1);
    raw[dstRow] = 1;
    for (let i = 0; i < stride; i += 1) {
      const left = i >= 3 ? rgb[srcRow + i - 3]! : 0;
      raw[dstRow + 1 + i] = (rgb[srcRow + i]! - left) & 0xff;
    }
  }

  const ihdr = new Uint8Array(13);
  writeUint32BE(ihdr, 0, width);
  writeUint32BE(ihdr, 4, height);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = NodeZlib.deflateSync(raw, { level: 6 });
  const ihdrChunk = makePngChunk("IHDR", ihdr);
  const idatChunk = makePngChunk("IDAT", compressed);
  const iendChunk = makePngChunk("IEND", new Uint8Array(0));

  const out = new Uint8Array(
    PNG_SIGNATURE.length + ihdrChunk.length + idatChunk.length + iendChunk.length,
  );
  let offset = 0;
  out.set(PNG_SIGNATURE, offset);
  offset += PNG_SIGNATURE.length;
  out.set(ihdrChunk, offset);
  offset += ihdrChunk.length;
  out.set(idatChunk, offset);
  offset += idatChunk.length;
  out.set(iendChunk, offset);
  return out;
}

/** Separable area-averaging downscale for crisp screenshot resizing (`newWidth <= width`, `newHeight <= height`). */
function downscaleRgb(image: RgbImage, newWidth: number, newHeight: number): RgbImage {
  const { width, height, rgb } = image;
  if (width === newWidth && height === newHeight) return image;

  let horiz: Uint8Array;
  if (width === newWidth) {
    horiz = rgb;
  } else {
    horiz = new Uint8Array(newWidth * height * 3);
    const xRatio = width / newWidth;
    for (let dx = 0; dx < newWidth; dx += 1) {
      const start = dx * xRatio;
      const end = (dx + 1) * xRatio;
      const s0 = Math.floor(start);
      const s1 = Math.min(width - 1, Math.ceil(end) - 1);
      for (let y = 0; y < height; y += 1) {
        let r = 0;
        let g = 0;
        let b = 0;
        let weightSum = 0;
        const rowSrc = y * width * 3;
        for (let sx = s0; sx <= s1; sx += 1) {
          const w = Math.min(sx + 1, end) - Math.max(sx, start);
          const si = rowSrc + sx * 3;
          r += rgb[si]! * w;
          g += rgb[si + 1]! * w;
          b += rgb[si + 2]! * w;
          weightSum += w;
        }
        const di = (y * newWidth + dx) * 3;
        horiz[di] = Math.round(r / weightSum);
        horiz[di + 1] = Math.round(g / weightSum);
        horiz[di + 2] = Math.round(b / weightSum);
      }
    }
  }

  if (height === newHeight) {
    return { width: newWidth, height: newHeight, rgb: horiz };
  }

  const out = new Uint8Array(newWidth * newHeight * 3);
  const yRatio = height / newHeight;
  for (let dy = 0; dy < newHeight; dy += 1) {
    const start = dy * yRatio;
    const end = (dy + 1) * yRatio;
    const s0 = Math.floor(start);
    const s1 = Math.min(height - 1, Math.ceil(end) - 1);
    const rowDst = dy * newWidth * 3;
    for (let x = 0; x < newWidth; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let weightSum = 0;
      for (let sy = s0; sy <= s1; sy += 1) {
        const w = Math.min(sy + 1, end) - Math.max(sy, start);
        const si = (sy * newWidth + x) * 3;
        r += horiz[si]! * w;
        g += horiz[si + 1]! * w;
        b += horiz[si + 2]! * w;
        weightSum += w;
      }
      const di = rowDst + x * 3;
      out[di] = Math.round(r / weightSum);
      out[di + 1] = Math.round(g / weightSum);
      out[di + 2] = Math.round(b / weightSum);
    }
  }

  return { width: newWidth, height: newHeight, rgb: out };
}

function fitLabelText(text: string, maxPixels: number, scale: number): string {
  const charAdvance = 6 * scale;
  const maxChars = Math.max(1, Math.floor((maxPixels + scale) / charAdvance));
  if (text.length <= maxChars) return text;
  if (maxChars <= 3) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 3)}...`;
}

function drawCenteredLabel(
  canvas: Uint8Array,
  canvasW: number,
  canvasH: number,
  rawText: string,
  x0: number,
  boxW: number,
  y0: number,
  scale: number,
): void {
  const text = fitLabelText(rawText, Math.max(6, boxW - 8), scale);
  const charAdvance = 6 * scale;
  const totalW = Math.max(0, text.length * charAdvance - scale);
  const startX = x0 + Math.max(0, Math.floor((boxW - totalW) / 2));
  const xEnd = Math.min(canvasW, x0 + boxW);

  for (let idx = 0; idx < text.length; idx += 1) {
    const ch = text[idx]!;
    const glyph = FONT_5X9[ch] ?? FONT_5X9[ch.toUpperCase()] ?? FONT_5X9[" "]!;
    const gx = startX + idx * charAdvance;
    for (let gy = 0; gy < glyph.length; gy += 1) {
      const row = glyph[gy]!;
      for (let gxIdx = 0; gxIdx < row.length; gxIdx += 1) {
        if (row[gxIdx] !== "1") continue;
        for (let dy = 0; dy < scale; dy += 1) {
          const py = y0 + gy * scale + dy;
          if (py < 0 || py >= canvasH) continue;
          for (let dx = 0; dx < scale; dx += 1) {
            const px = gx + gxIdx * scale + dx;
            if (px < x0 || px >= xEnd) continue;
            const di = (py * canvasW + px) * 3;
            canvas[di] = FG_R;
            canvas[di + 1] = FG_G;
            canvas[di + 2] = FG_B;
          }
        }
      }
    }
  }
}

function stitchImagesToPng(
  inputImages: ReadonlyArray<RgbImage>,
  labels: ReadonlyArray<string>,
  options: { readonly maxWidth?: number | undefined; readonly gap?: number | undefined } = {},
): Effect.Effect<Uint8Array, AssetMediaError> {
  const maxWidth = options.maxWidth ?? DEFAULT_STITCH_MAX_WIDTH;
  const gap = options.gap ?? DEFAULT_STITCH_GAP;

  // Compute final panel dimensions once so tall images are resized in a single pass.
  const minH = Math.min(...inputImages.map((img) => img.height));
  const matchedWidths = inputImages.map((img) =>
    img.height === minH ? img.width : Math.max(1, Math.round((img.width * minH) / img.height)),
  );
  const totalGaps = gap * (inputImages.length + 1);
  const sumMatchedW = matchedWidths.reduce((acc, w) => acc + w, 0);

  let targetH = minH;
  let finalWidths = matchedWidths;
  if (maxWidth > 0 && sumMatchedW + totalGaps > maxWidth) {
    const availW = Math.max(inputImages.length, maxWidth - totalGaps);
    const scale = availW / sumMatchedW;
    targetH = Math.max(1, Math.round(minH * scale));
    finalWidths = matchedWidths.map((w) => Math.max(1, Math.round(w * scale)));
  }

  const maxPanelW = Math.max(...finalWidths);
  let textScale = Math.max(2, Math.min(4, Math.round(maxPanelW / 150)));
  // Step down text scale if a label would overflow its panel so adjacent labels never collide.
  while (textScale > 1) {
    const fitsAll = finalWidths.every((panelW, index) => {
      const label = labels[index] ?? "";
      const requiredW = Math.max(0, label.length * 6 * textScale - textScale);
      return requiredW <= Math.max(0, panelW - 8);
    });
    if (fitsAll) break;
    textScale -= 1;
  }

  const headerH = 7 * textScale + 24;
  const canvasW = finalWidths.reduce((acc, w) => acc + w, 0) + totalGaps;
  const canvasH = headerH + targetH + gap * 2;
  if (
    canvasW > MAX_PNG_DIMENSION ||
    canvasH > MAX_PNG_DIMENSION ||
    canvasW * canvasH > MAX_PNG_PIXELS
  ) {
    return Effect.fail(
      new AssetMediaError({
        detail: `Stitched image dimensions (${canvasW}x${canvasH}) exceed the maximum supported size. Set a lower stitch.maxWidth.`,
      }),
    );
  }

  const panels = inputImages.map((img, i) => downscaleRgb(img, finalWidths[i]!, targetH));
  const canvas = new Uint8Array(canvasW * canvasH * 3);
  for (let i = 0; i < canvas.length; i += 3) {
    canvas[i] = BG_R;
    canvas[i + 1] = BG_G;
    canvas[i + 2] = BG_B;
  }

  const topY = headerH + gap;
  const textY = Math.floor((topY - 7 * textScale) / 2);
  let xCursor = gap;
  for (let i = 0; i < panels.length; i += 1) {
    const panel = panels[i]!;
    const label = labels[i] ?? "";
    if (label.length > 0) {
      drawCenteredLabel(canvas, canvasW, canvasH, label, xCursor, panel.width, textY, textScale);
    }
    const rowBytes = panel.width * 3;
    for (let y = 0; y < panel.height; y += 1) {
      const dstOffset = ((topY + y) * canvasW + xCursor) * 3;
      const srcOffset = y * rowBytes;
      canvas.set(panel.rgb.subarray(srcOffset, srcOffset + rowBytes), dstOffset);
    }
    xCursor += panel.width + gap;
  }

  return Effect.succeed(encodePngRgb({ width: canvasW, height: canvasH, rgb: canvas }));
}

function isCommandNotFound(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    if ("reason" in error && typeof error.reason === "object" && error.reason !== null) {
      const reason = error.reason as { readonly _tag?: unknown; readonly cause?: unknown };
      if (reason._tag === "NotFound") return true;
      if (
        typeof reason.cause === "object" &&
        reason.cause !== null &&
        "code" in reason.cause &&
        (reason.cause as { readonly code?: unknown }).code === "ENOENT"
      ) {
        return true;
      }
    }
    if ("code" in error && (error as { readonly code?: unknown }).code === "ENOENT") return true;
  }
  return false;
}

const runExternalTool = Effect.fn("PullRequestsToolkit.runExternalTool")(function* (
  command: string,
  args: ReadonlyArray<string>,
  timeout: Duration.Duration,
  captureStdout = false,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(command, args, {
          stdin: "ignore",
          stdout: captureStdout ? "pipe" : "ignore",
          stderr: "pipe",
          forceKillAfter: "2 seconds",
        }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          captureStdout
            ? collectUint8StreamText({
                stream: child.stdout,
                maxBytes: MAX_TOOL_OUTPUT_BYTES,
              }).pipe(Effect.map((collected) => collected.text))
            : Effect.succeed(""),
          collectUint8StreamText({
            stream: child.stderr,
            maxBytes: MAX_TOOL_OUTPUT_BYTES,
            truncatedMarker: "\n...(truncated)",
          }).pipe(Effect.map((collected) => collected.text.trim())),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { exitCode: Number(exitCode), stdout, stderr };
    }),
  ).pipe(Effect.timeout(timeout));
});

const resolveRegularFile = Effect.fn("PullRequestsToolkit.resolveRegularFile")(function* (
  cwd: string,
  inputPath: string,
  maxBytes?: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolved = path.isAbsolute(inputPath) ? inputPath : path.resolve(cwd, inputPath);
  const info = yield* fs.stat(resolved).pipe(
    Effect.mapError(
      (cause) =>
        new AssetMediaError({
          detail:
            cause.reason._tag === "NotFound"
              ? `File not found: ${inputPath}`
              : `Could not read file: ${inputPath}`,
          cause,
        }),
    ),
  );
  if (info.type !== "File") {
    return yield* new AssetMediaError({ detail: `Not a regular file: ${inputPath}` });
  }
  if (maxBytes !== undefined && info.size > BigInt(maxBytes)) {
    return yield* new AssetMediaError({
      detail: `File "${path.basename(resolved)}" is too large (${info.size.toString()} bytes; max ${maxBytes} bytes).`,
    });
  }
  return resolved;
});

function assertStitchImageExtension(
  filePath: string,
  path: Path.Path,
): Effect.Effect<void, AssetMediaError> {
  const ext = path.extname(filePath).toLowerCase();
  if (!STITCH_IMAGE_EXTENSIONS.has(ext)) {
    return Effect.fail(
      new AssetMediaError({
        detail: `Unsupported image format for stitching "${path.basename(filePath)}". Allowed extensions: .png, .jpg, .jpeg, .webp, .gif, .bmp, .tif, .tiff, .heic.`,
      }),
    );
  }
  return Effect.void;
}

const readBoundedTranscodedPng = Effect.fn("PullRequestsToolkit.readBoundedTranscodedPng")(
  function* (outPath: string, sourcePath: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const info = yield* fs.stat(outPath).pipe(
      Effect.mapError(
        (cause) =>
          new AssetMediaError({
            detail: `Could not read converted PNG for "${path.basename(sourcePath)}".`,
            cause,
          }),
      ),
    );
    if (info.type !== "File") {
      return yield* new AssetMediaError({
        detail: `Converted PNG for "${path.basename(sourcePath)}" is not a regular file.`,
      });
    }
    if (info.size > BigInt(MAX_STITCH_INPUT_BYTES)) {
      return yield* new AssetMediaError({
        detail: `Converted PNG for "${path.basename(sourcePath)}" is too large (${info.size.toString()} bytes; max ${MAX_STITCH_INPUT_BYTES} bytes).`,
      });
    }
    return yield* fs.readFile(outPath).pipe(
      Effect.mapError(
        (cause) =>
          new AssetMediaError({
            detail: `Could not read converted PNG for "${path.basename(sourcePath)}".`,
            cause,
          }),
      ),
    );
  },
);

function hasAllowedRasterMagic(bytes: Uint8Array): boolean {
  if (hasPngSignature(bytes)) return true;
  // JPEG
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true;
  // GIF87a / GIF89a
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return true;
  }
  // BMP
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return true;
  // TIFF (little-endian or big-endian)
  if (
    bytes.length >= 4 &&
    ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a))
  ) {
    return true;
  }
  // WebP (RIFF....WEBP)
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return true;
  }
  // HEIF/HEIC (ISO BMFF ftyp box)
  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    const brand = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!);
    return HEIF_BRANDS.has(brand);
  }
  return false;
}

const transcodeImageToPng = Effect.fn("PullRequestsToolkit.transcodeImageToPng")(function* (
  sourcePath: string,
  tempDir: string,
  index: number,
) {
  const path = yield* Path.Path;
  const outPath = path.join(tempDir, `panel-${index}.png`);

  const ffmpegResult = yield* runExternalTool(
    "ffmpeg",
    [
      "-y",
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      "-protocol_whitelist",
      "file",
      "-format_whitelist",
      FFMPEG_IMAGE_FORMAT_WHITELIST,
      "-i",
      sourcePath,
      "-frames:v",
      "1",
      "-pix_fmt",
      "rgba",
      "-f",
      "image2",
      "-c:v",
      "png",
      outPath,
    ],
    IMAGE_CONVERT_TIMEOUT,
  ).pipe(
    Effect.map((result) => ({ kind: "ran" as const, ...result })),
    Effect.catch((error) =>
      isCommandNotFound(error)
        ? Effect.succeed({ kind: "not-found" as const })
        : Effect.fail(
            new AssetMediaError({
              detail: `ffmpeg failed while converting "${path.basename(sourcePath)}" to PNG.`,
              cause: error,
            }),
          ),
    ),
  );

  if (ffmpegResult.kind === "ran" && ffmpegResult.exitCode === 0) {
    return yield* readBoundedTranscodedPng(outPath, sourcePath);
  }

  let sipsErrorDetail: string | undefined;
  const platform = yield* HostProcess.Platform;
  const allowSipsFallback =
    ffmpegResult.kind === "not-found" || path.extname(sourcePath).toLowerCase() === ".heic";
  if (platform === "darwin" && allowSipsFallback) {
    const sipsResult = yield* runExternalTool(
      "/usr/bin/sips",
      ["-s", "format", "png", sourcePath, "--out", outPath],
      IMAGE_CONVERT_TIMEOUT,
    ).pipe(
      Effect.map((result) => ({ kind: "ran" as const, ...result })),
      Effect.catch((cause) => Effect.succeed({ kind: "failed" as const, cause })),
    );
    if (sipsResult.kind === "ran" && sipsResult.exitCode === 0) {
      return yield* readBoundedTranscodedPng(outPath, sourcePath);
    }
    if (sipsResult.kind === "ran") {
      sipsErrorDetail = `sips could not convert "${path.basename(sourcePath)}" to PNG${sipsResult.stderr ? `: ${sipsResult.stderr}` : "."}`;
    }
  }

  if (ffmpegResult.kind === "ran") {
    return yield* new AssetMediaError({
      detail: `ffmpeg could not convert "${path.basename(sourcePath)}" to PNG${ffmpegResult.stderr ? `: ${ffmpegResult.stderr}` : "."}`,
    });
  }
  if (sipsErrorDetail !== undefined) {
    return yield* new AssetMediaError({ detail: sipsErrorDetail });
  }

  return yield* new AssetMediaError({
    detail: `Cannot stitch non-PNG image "${path.basename(sourcePath)}" because ffmpeg is not available on PATH.`,
  });
});

function sanitizeOutputPngName(
  rawName: string | undefined,
  imageCount: number,
  path: Path.Path,
): Effect.Effect<string, AssetMediaError> {
  if (rawName === undefined) {
    return Effect.succeed(imageCount === 2 ? "before-after.png" : "comparison.png");
  }
  const trimmed = rawName.trim();
  if (
    trimmed.length === 0 ||
    trimmed.startsWith(".") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    CONTROL_CHAR_PATTERN.test(trimmed) ||
    path.basename(trimmed) !== trimmed
  ) {
    return Effect.fail(
      new AssetMediaError({
        detail: `Invalid stitch.name "${rawName}": expected a plain filename without path separators or leading dot.`,
      }),
    );
  }
  return Effect.succeed(trimmed.toLowerCase().endsWith(".png") ? trimmed : `${trimmed}.png`);
}

function isVideoPath(filePath: string, path: Path.Path): boolean {
  return VIDEO_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

export const validatePrepareAssetsOptions = Effect.fn(
  "PullRequestsToolkit.validatePrepareAssetsOptions",
)(function* (input: Omit<PrepareAssetsInput, "cwd">) {
  const path = yield* Path.Path;
  if (input.paths.length > MAX_ASSET_PATHS) {
    return yield* new AssetMediaError({
      detail: `Too many asset paths (${input.paths.length}; max ${MAX_ASSET_PATHS}).`,
    });
  }
  const wantsTrim = input.trimStartSec !== undefined || input.trimEndSec !== undefined;
  const wantsVideoProcessing =
    wantsTrim || input.normalizeVideo === true || input.fps !== undefined;

  if (input.stitch !== undefined && wantsVideoProcessing) {
    return yield* new AssetMediaError({
      detail: "stitch cannot be combined with video trimming or normalization options.",
    });
  }

  if (input.stitch !== undefined) {
    if (input.paths.length < 2) {
      return yield* new AssetMediaError({
        detail: "stitch requires at least 2 image paths.",
      });
    }
    if (input.stitch.labels !== undefined && input.stitch.labels.length !== input.paths.length) {
      return yield* new AssetMediaError({
        detail: `stitch.labels must have the same number of entries as paths (got ${input.stitch.labels.length} labels for ${input.paths.length} images).`,
      });
    }
    yield* sanitizeOutputPngName(input.stitch.name, input.paths.length, path);
    return;
  }

  if (wantsVideoProcessing) {
    if (input.trimEndSec !== undefined && input.trimEndSec <= (input.trimStartSec ?? 0)) {
      return yield* new AssetMediaError({
        detail: "trimEndSec must be greater than trimStartSec.",
      });
    }
    if (!input.paths.some((filePath) => isVideoPath(filePath, path))) {
      return yield* new AssetMediaError({
        detail:
          "Video trimming/normalization requires at least one video file (.mov, .mp4, .webm) in paths.",
      });
    }
  }
});

export const prepareAssetsForUpload = Effect.fn("PullRequestsToolkit.prepareAssetsForUpload")(
  function* (input: PrepareAssetsInput) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const displayPaths = input.displayPaths ?? input.paths;

    yield* validatePrepareAssetsOptions(input);

    const wantsTrim = input.trimStartSec !== undefined || input.trimEndSec !== undefined;
    const wantsVideoProcessing =
      wantsTrim || input.normalizeVideo === true || input.fps !== undefined;

    if (input.stitch === undefined && !wantsVideoProcessing) {
      const prepared: PreparedAssets = {
        uploadPaths: input.paths,
        displayPaths,
      };
      return prepared;
    }

    if (input.stitch !== undefined) {
      const outputName = yield* sanitizeOutputPngName(input.stitch.name, input.paths.length, path);
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pr-asset-" }).pipe(
        Effect.mapError(
          (cause) =>
            new AssetMediaError({
              detail: "Could not create temp directory for stitching.",
              cause,
            }),
        ),
      );

      let totalDecodedPixels = 0;
      const decodedImages = yield* Effect.forEach(input.paths, (inputPath, index) =>
        Effect.gen(function* () {
          const resolved = yield* resolveRegularFile(input.cwd, inputPath, MAX_STITCH_INPUT_BYTES);
          yield* assertStitchImageExtension(resolved, path);
          const bytes = yield* fs
            .readFile(resolved)
            .pipe(
              Effect.mapError(
                (cause) =>
                  new AssetMediaError({ detail: `Could not read file: ${inputPath}`, cause }),
              ),
            );
          if (!hasAllowedRasterMagic(bytes)) {
            return yield* new AssetMediaError({
              detail: `File "${path.basename(resolved)}" does not have a supported raster image header.`,
            });
          }
          const first = decodePngRgb(bytes, path.basename(resolved));
          let image: RgbImage;
          if (first.ok) {
            image = first.image;
          } else {
            if (!first.transcodeRecommended) {
              return yield* new AssetMediaError({ detail: first.detail });
            }
            const pngBytes = yield* transcodeImageToPng(resolved, tempDir, index);
            const second = decodePngRgb(pngBytes, path.basename(resolved));
            if (!second.ok) {
              return yield* new AssetMediaError({ detail: second.detail });
            }
            image = second.image;
          }
          totalDecodedPixels += image.width * image.height;
          if (totalDecodedPixels > MAX_STITCH_TOTAL_PIXELS) {
            return yield* new AssetMediaError({
              detail: `Combined stitched input images exceed the maximum supported pixel budget (${MAX_STITCH_TOTAL_PIXELS} pixels).`,
            });
          }
          return image;
        }),
      );

      const labels =
        input.stitch.labels ??
        (displayPaths.length === 2
          ? ["Before", "After"]
          : displayPaths.map((filePath) => path.basename(filePath, path.extname(filePath))));

      const stitchedPng = yield* stitchImagesToPng(decodedImages, labels, {
        maxWidth: input.stitch.maxWidth,
        gap: input.stitch.gap,
      });
      const outputPath = path.join(tempDir, outputName);
      yield* fs.writeFile(outputPath, stitchedPng).pipe(
        Effect.mapError(
          (cause) =>
            new AssetMediaError({
              detail: `Could not write stitched PNG "${outputName}".`,
              cause,
            }),
        ),
      );
      const prepared: PreparedAssets = {
        uploadPaths: [outputPath],
        displayPaths: [outputName],
      };
      return prepared;
    }

    // Video trimming / normalization path
    const trimStartSec = input.trimStartSec;
    const trimEndSec = input.trimEndSec;
    const videoFlags = input.paths.map((filePath) => isVideoPath(filePath, path));

    const targetFps = input.fps ?? DEFAULT_VIDEO_FPS;
    const requireFfmpeg = wantsTrim || input.fps !== undefined;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pr-asset-" }).pipe(
      Effect.mapError(
        (cause) =>
          new AssetMediaError({
            detail: "Could not create temp directory for video processing.",
            cause,
          }),
      ),
    );

    const uploadPaths: Array<string> = [];
    let ffmpegUnavailableFallback = false;

    for (let index = 0; index < input.paths.length; index += 1) {
      const inputPath = input.paths[index]!;
      if (!videoFlags[index]) {
        uploadPaths.push(inputPath);
        continue;
      }

      const resolved = yield* resolveRegularFile(input.cwd, inputPath);
      const outSubDir = path.join(tempDir, String(index));
      yield* fs.makeDirectory(outSubDir, { recursive: true }).pipe(
        Effect.mapError(
          (cause) =>
            new AssetMediaError({
              detail: "Could not create temp directory for video output.",
              cause,
            }),
        ),
      );
      const stem = path.basename(resolved, path.extname(resolved)) || "video";
      const outPath = path.join(outSubDir, `${stem}.mp4`);

      const args = [
        "-y",
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        "file",
        "-format_whitelist",
        FFMPEG_VIDEO_FORMAT_WHITELIST,
        "-i",
        resolved,
        ...(trimStartSec !== undefined && trimStartSec > 0 ? ["-ss", String(trimStartSec)] : []),
        ...(trimEndSec !== undefined ? ["-t", String(trimEndSec - (trimStartSec ?? 0))] : []),
        "-vf",
        `fps=${targetFps},scale=trunc(iw/2)*2:trunc(ih/2)*2`,
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "23",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-movflags",
        "+faststart",
        "-progress",
        "pipe:1",
        outPath,
      ];

      const result = yield* runExternalTool("ffmpeg", args, FFMPEG_TIMEOUT, true).pipe(
        Effect.map((outcome) => ({ kind: "ran" as const, ...outcome })),
        Effect.catch((error) =>
          isCommandNotFound(error)
            ? Effect.succeed({ kind: "not-found" as const })
            : Effect.fail(
                new AssetMediaError({
                  detail: `ffmpeg failed while processing "${path.basename(resolved)}".`,
                  cause: error,
                }),
              ),
        ),
      );

      if (result.kind === "not-found") {
        if (requireFfmpeg) {
          return yield* new AssetMediaError({
            detail:
              "ffmpeg was not found on PATH. Install ffmpeg to trim or re-encode video files.",
          });
        }
        ffmpegUnavailableFallback = true;
        uploadPaths.push(inputPath);
        continue;
      }

      if (result.exitCode !== 0) {
        return yield* new AssetMediaError({
          detail: `ffmpeg exited with code ${result.exitCode} while processing "${path.basename(resolved)}"${result.stderr ? `: ${result.stderr}` : "."}`,
        });
      }

      const outStat = yield* fs.stat(outPath).pipe(
        Effect.mapError(
          (cause) =>
            new AssetMediaError({
              detail: `ffmpeg did not produce output video for "${path.basename(resolved)}".`,
              cause,
            }),
        ),
      );
      if (outStat.size <= 0n || !/^frame=[1-9]\d*$/m.test(result.stdout)) {
        return yield* new AssetMediaError({
          detail: `ffmpeg produced an empty video (0 frames) for "${path.basename(resolved)}". Check trimStartSec/trimEndSec against the recording duration.`,
        });
      }

      uploadPaths.push(outPath);
    }

    const prepared: PreparedAssets = {
      uploadPaths,
      displayPaths,
      ...(ffmpegUnavailableFallback
        ? {
            note: "ffmpeg was not found on PATH; uploaded original video without 30fps MP4 normalization.",
          }
        : {}),
    };
    return prepared;
  },
);
