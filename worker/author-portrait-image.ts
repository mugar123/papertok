export interface PortraitDimensions { width: number; height: number; contentType: 'image/png' | 'image/jpeg' | 'image/webp' }

function dimensions(width: number, height: number, contentType: PortraitDimensions['contentType']): PortraitDimensions | null {
  return width >= 32 && height >= 32 && width <= 4096 && height <= 4096 && width * height <= 16_000_000
    ? { width, height, contentType } : null;
}

function text(bytes: Uint8Array, from: number, length: number) {
  return String.fromCharCode(...bytes.subarray(from, from + length));
}

function png(bytes: Uint8Array, view: DataView): PortraitDimensions | null {
  if (bytes.length < 45 || text(bytes, 0, 8) !== '\x89PNG\r\n\x1a\n') return null;
  let result: PortraitDimensions | null = null;
  let data = false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = view.getUint32(offset);
    const type = text(bytes, offset + 4, 4);
    const end = offset + 12 + length;
    if (end > bytes.length) return null;
    let crc = 0xffffffff;
    for (let index = offset + 4; index < end - 4; index++) {
      crc ^= bytes[index];
      for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
    if (((crc ^ 0xffffffff) >>> 0) !== view.getUint32(end - 4)) return null;
    if (offset === 8) {
      if (type !== 'IHDR' || length !== 13) return null;
      result = dimensions(view.getUint32(offset + 8), view.getUint32(offset + 12), 'image/png');
      if (!result || bytes[offset + 18] !== 0 || bytes[offset + 19] !== 0 || bytes[offset + 20] > 1) return null;
    } else if (type === 'IHDR' || type === 'acTL') return null;
    if (type === 'IDAT' && length > 0) data = true;
    if (type === 'IEND') return length === 0 && end === bytes.length && data ? result : null;
    offset = end;
  }
  return null;
}

function jpeg(bytes: Uint8Array, view: DataView): PortraitDimensions | null {
  if (bytes.length < 16 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let result: PortraitDimensions | null = null;
  let scan = false;
  for (let offset = 2; offset < bytes.length;) {
    if (bytes[offset++] !== 0xff) return null;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xd9) return scan && offset === bytes.length ? result : null;
    if (offset + 2 > bytes.length || marker === 0xd8 || marker === 0x00) return null;
    const length = view.getUint16(offset);
    if (length < 2 || offset + length > bytes.length) return null;
    if (marker === 0xc0 || marker === 0xc2) {
      if (result || length < 11 || bytes[offset + 2] !== 8 || length !== 8 + bytes[offset + 7] * 3) return null;
      result = dimensions(view.getUint16(offset + 5), view.getUint16(offset + 3), 'image/jpeg');
      if (!result) return null;
    }
    offset += length;
    if (marker === 0xda) {
      if (!result || length < 6) return null;
      scan = true;
      while (offset < bytes.length) {
        if (bytes[offset] !== 0xff) { offset++; continue; }
        const next = bytes[offset + 1];
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) { offset += 2; continue; }
        break;
      }
    }
  }
  return null;
}

function webp(bytes: Uint8Array, view: DataView): PortraitDimensions | null {
  if (bytes.length < 30 || text(bytes, 0, 4) !== 'RIFF' || text(bytes, 8, 4) !== 'WEBP' || view.getUint32(4, true) + 8 !== bytes.length) return null;
  let result: PortraitDimensions | null = null;
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const type = text(bytes, offset, 4);
    const length = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const end = start + length + (length % 2);
    if (end > bytes.length || type === 'ANIM' || type === 'ANMF') return null;
    if (type === 'VP8X' && (length !== 10 || (bytes[start] & 2) !== 0)) return null;
    if (type === 'VP8 ') {
      if (result || length < 11 || (bytes[start] & 1) !== 0 || text(bytes, start + 3, 3) !== '\x9d\x01\x2a') return null;
      result = dimensions(view.getUint16(start + 6, true) & 0x3fff, view.getUint16(start + 8, true) & 0x3fff, 'image/webp');
      if (!result) return null;
    }
    if (type === 'VP8L') {
      if (result || length < 6 || bytes[start] !== 0x2f || bytes[start + 4] >> 5 !== 0) return null;
      const bits = view.getUint32(start + 1, true);
      result = dimensions((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1, 'image/webp');
      if (!result) return null;
    }
    if (end === bytes.length) return result;
    offset = end;
  }
  return null;
}

/** Reads bounded raster framing and dimensions; the browser still decodes compressed pixels. */
export function readPortraitDimensions(bytes: Uint8Array): PortraitDimensions | null {
  if (bytes.length > 2_000_000) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return png(bytes, view) || jpeg(bytes, view) || webp(bytes, view);
}
