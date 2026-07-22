export interface ImageDimensions {
  width: number;
  height: number;
}

/**
 * Reads pixel dimensions from an image buffer with zero dependencies. Images
 * uploaded as vision attachments MUST carry width+height (they route to
 * `/api/files/images`), so this probes the common web formats from their
 * headers. Returns `null` for formats it cannot decode — the caller then falls
 * back to a plain document upload.
 */
export const probeImageDimensions = (buffer: Buffer): ImageDimensions | null =>
  probePng(buffer) ??
  probeGif(buffer) ??
  probeJpeg(buffer) ??
  probeWebp(buffer) ??
  probeBmp(buffer);

const probePng = (buffer: Buffer): ImageDimensions | null => {
  if (buffer.length < 24) {
    return null;
  }
  const signature = buffer.readUInt32BE(0) === 0x89504e47 && buffer.readUInt32BE(4) === 0x0d0a1a0a;
  if (!signature || buffer.toString('ascii', 12, 16) !== 'IHDR') {
    return null;
  }
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
};

const probeGif = (buffer: Buffer): ImageDimensions | null => {
  if (buffer.length < 10) {
    return null;
  }
  const header = buffer.toString('ascii', 0, 6);
  if (header !== 'GIF87a' && header !== 'GIF89a') {
    return null;
  }
  return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
};

const probeBmp = (buffer: Buffer): ImageDimensions | null => {
  if (buffer.length < 26 || buffer.toString('ascii', 0, 2) !== 'BM') {
    return null;
  }
  return { width: buffer.readInt32LE(18), height: Math.abs(buffer.readInt32LE(22)) };
};

const probeWebp = (buffer: Buffer): ImageDimensions | null => {
  if (buffer.length < 30 || buffer.toString('ascii', 0, 4) !== 'RIFF') {
    return null;
  }
  if (buffer.toString('ascii', 8, 12) !== 'WEBP') {
    return null;
  }
  const format = buffer.toString('ascii', 12, 16);
  if (format === 'VP8 ') {
    return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
  }
  if (format === 'VP8L') {
    const bits = buffer.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (format === 'VP8X') {
    const width = 1 + (buffer.readUIntLE(24, 3) & 0xffffff);
    const height = 1 + (buffer.readUIntLE(27, 3) & 0xffffff);
    return { width, height };
  }
  return null;
};

const JPEG_START = 0xffd8;
const SOF_MARKERS = new Set([
  0xffc0, 0xffc1, 0xffc2, 0xffc3, 0xffc5, 0xffc6, 0xffc7, 0xffc9, 0xffca, 0xffcb, 0xffcd, 0xffce,
  0xffcf,
]);

const probeJpeg = (buffer: Buffer): ImageDimensions | null => {
  if (buffer.length < 4 || buffer.readUInt16BE(0) !== JPEG_START) {
    return null;
  }
  let offset = 2;
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buffer.readUInt16BE(offset);
    const segmentLength = buffer.readUInt16BE(offset + 2);
    if (SOF_MARKERS.has(marker)) {
      return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
    }
    offset += 2 + segmentLength;
  }
  return null;
};
