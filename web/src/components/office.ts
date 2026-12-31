// Read only named text parts of ordinary non-ZIP64 Office archives. Never
// follow relationships or expand embedded objects. Treat all lengths as untrusted.
function parts(input: Uint8Array<ArrayBuffer>) {
  const view = new DataView(input.buffer);
  const u16 = (i: number) => view.getUint16(i, true);
  const u32 = (i: number) => view.getUint32(i, true);
  const end = input.length - 22;
  if (end < 0 || u32(end) !== 0x06054b50 || u32(end + 4) || u16(end + 10) > 1024) throw Error();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const entries = new Map<string, number>();
  let index = u32(end + 16);
  for (let i = 0; i < u16(end + 10); i++) {
    if (u32(index) !== 0x02014b50 || u16(index + 28) > 512) throw Error();
    const name = decoder.decode(input.subarray(index + 46, index + 46 + u16(index + 28)));
    if (entries.has(name)) throw Error();
    entries.set(name, index);
    index += 46 + u16(index + 28) + u16(index + 30) + u16(index + 32);
  }
  if (index !== end) throw Error();
  let remaining = 3 * 1024 * 1024;
  async function read(name: string) {
    const i = entries.get(name);
    if (i === undefined) throw Error();
    const local = u32(i + 42),
      method = u16(i + 10),
      length = u32(i + 20),
      size = u32(i + 24);
    if (
      u32(local) !== 0x04034b50 ||
      u16(i + 8) & 1 ||
      ![0, 8].includes(method) ||
      size > Math.min(remaining, 1048576) ||
      length > 1048576 ||
      size > length * 150
    )
      throw Error();
    const start = local + 30 + u16(local + 26) + u16(local + 28);
    if (start + length > u32(end + 16)) throw Error();
    remaining -= size;
    let bytes = input.subarray(start, start + length);
    if (method === 8) {
      // Feeding the decompressor small blocks also caps its internal queue
      // when the actual expansion is much larger than the declared size.
      const compressed = bytes;
      let pos = 0;
      const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
        pull(controller) {
          if (pos >= compressed.length) controller.close();
          else {
            controller.enqueue(compressed.subarray(pos, pos + 1024));
            pos += 1024;
          }
        },
      });
      const reader = stream.pipeThrough(new DecompressionStream("deflate-raw")).getReader();
      bytes = new Uint8Array(size);
      let written = 0;
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes.set(chunk.value, written);
          written += chunk.value.length;
        }
      } finally {
        await reader.cancel();
      }
      if (written !== size) throw Error();
    } else if (bytes.length !== size) throw Error();
    const xml = decoder.decode(bytes).replace(/^<\?xml\s[^?]*\?>/, "");
    if (xml.includes("<!") || xml.includes("<?") || xml.split("<", 30001).length > 30000) throw Error();
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    if (doc.querySelector("parsererror")) throw Error();
    // Limit repeated scans of nested content in malformed documents.
    const walk = doc.createTreeWalker(doc, NodeFilter.SHOW_ELEMENT);
    while (walk.nextNode()) {
      let depth = 0;
      for (let parent = walk.currentNode.parentElement; parent; parent = parent.parentElement) {
        if (++depth > 64) throw Error();
      }
    }
    return doc;
  }
  return {
    read,
    names: Array.from(entries.keys()).sort((a, b) => a.localeCompare(b, "en", { numeric: true })),
  };
}

const elements = (node: Document | Element, name: string, limit: number) =>
  Array.from(node.getElementsByTagNameNS("*", name)).slice(0, limit);
const value = (node: Element) => node.textContent?.slice(0, 512) ?? "";

export async function office(data: Uint8Array<ArrayBuffer>, type: "docx" | "xlsx" | "pptx") {
  const { read, names } = parts(data);
  let result = "";
  if (type === "xlsx") {
    const shared = names.includes("xl/sharedStrings.xml")
      ? elements(await read("xl/sharedStrings.xml"), "si", 5000).map(value)
      : [];
    const sheets = names.filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).slice(0, 4);
    for (const [index, name] of sheets.entries()) {
      const doc = await read(name);
      result += "工作表 " + (index + 1) + "\n";
      for (const row of elements(doc, "row", 100)) {
        const cells: string[] = [];
        for (const cell of elements(row, "c", 24)) {
          const kind = cell.getAttribute("t");
          const data = elements(cell, kind === "inlineStr" ? "is" : "v", 1)[0];
          const text = data ? value(data) : "";
          const ref = cell.getAttribute("r");
          const column = /^([A-X])\d+$/.exec(ref ?? "");
          if (ref && !column) continue;
          const col = column ? column[1].charCodeAt(0) - 65 : cells.length;
          if (col >= 24) continue;
          cells[col] = kind === "s" && text ? (shared[Number(text)] ?? "") : text;
        }
        result += cells.join("\t") + "\n";
        if (result.length >= 65536) break;
      }
      result += "\n";
    }
  } else {
    const docs =
      type === "docx"
        ? ["word/document.xml"]
        : names.filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).slice(0, 10);
    for (const [index, name] of docs.entries()) {
      const doc = await read(name);
      if (type === "pptx") result += "幻灯片 " + (index + 1) + "\n";
      for (const paragraph of elements(doc, "p", 500)) {
        result += elements(paragraph, "t", 100).map(value).join("") + "\n";
        if (result.length >= 65536) break;
      }
    }
  }
  if (!result.trim()) throw Error();
  return result.slice(0, 65536);
}
