export const imageLimit = 16 * 1024 * 1024;

function dimensions(width: number, height: number) {
  if (!width || !height || width > 8192 || height > 8192 || width * height > 16_000_000) throw Error();
}

// Inspect the first 64 KiB of the immutable, authenticated object before
// assigning its URL to an image decoder. DataView rejects truncated headers.
export function checkImageHeader(data: Uint8Array) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const u16 = (offset: number) => view.getUint16(offset);
  const little = (offset: number) => view.getUint16(offset, true);
  const tag = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) if (data[offset + i] !== value.charCodeAt(i)) return false;
    return true;
  };
  if (tag(0, "\x89PNG\r\n\x1a\n") && view.getUint32(8) === 13 && tag(12, "IHDR")) {
    return dimensions(view.getUint32(16), view.getUint32(20));
  }
  if (tag(0, "GIF87a") || tag(0, "GIF89a")) {
    const width = little(6),
      height = little(8);
    dimensions(width, height);
    // Some decoders enlarge the logical screen to fit the first frame.
    const flags = view.getUint8(10);
    let i = 13 + (flags & 128 ? 3 * (2 << (flags & 7)) : 0);
    while (data[i] === 0x21) {
      i += 2;
      while (data[i]) i += 1 + data[i];
      i++;
    }
    if (data[i] !== 0x2c) throw Error();
    const w = little(i + 5),
      h = little(i + 7);
    if (little(i + 1) + w > width || little(i + 3) + h > height) throw Error();
    return dimensions(w, h);
  }
  if (u16(0) === 0xffd8) {
    // Skip application and metadata segments to find the JPEG frame header.
    let i = 2;
    while (data[i] === 0xff) {
      while (data[i] === 0xff) i++;
      const marker = data[i++];
      const length = u16(i);
      if (length < 2 || i + length > data.length) throw Error();
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        if (length < 11) throw Error();
        return dimensions(u16(i + 5), u16(i + 3));
      }
      if (marker === 0xda || marker === 0xd9) throw Error();
      i += length;
    }
  }
  if (tag(0, "RIFF") && tag(8, "WEBP")) {
    let i = 12;
    while (i + 8 < data.length) {
      const length = view.getUint32(i + 4, true);
      const start = i + 8;
      if (tag(i, "VP8 ") && length >= 10 && tag(start + 3, "\x9d\x01\x2a")) {
        return dimensions(little(start + 6) & 0x3fff, little(start + 8) & 0x3fff);
      }
      if (tag(i, "VP8L") && length >= 5 && data[start] === 0x2f) {
        const packed = view.getUint32(start + 1, true);
        return dimensions(1 + (packed & 0x3fff), 1 + ((packed >>> 14) & 0x3fff));
      }
      // Check both the extended canvas and the underlying frame. Animation
      // has independent frames whose bounds cannot be established here.
      if (i === 12 && tag(i, "VP8X") && length === 10 && !(data[start] & 2)) {
        const size = (p: number) => 1 + little(p) + (view.getUint8(p + 2) << 16);
        dimensions(size(start + 4), size(start + 7));
      } else if (!tag(i, "ALPH") && !tag(i, "ICCP") && !tag(i, "EXIF") && !tag(i, "XMP ")) throw Error();
      i = start + length + (length & 1);
    }
  }
  throw Error();
}
