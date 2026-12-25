/**
 * lgpd-archive.ts (#16499) — texto de dentro de ZIP (e XLSX, DOCX, ODT...) e de
 * TAR, para a busca do pedido de exclusão.
 *
 * `null` = não dá para afirmar que o conteúdo foi todo lido (entrada cifrada,
 * compactada de novo, binária, formato fora do esperado): o arquivo segue como
 * `conferir`. PDF e os formatos binários do Office ficam de fora de propósito.
 */

import { isUtf8 } from "node:buffer";
import { gunzipSync, inflateRawSync } from "node:zlib";

const ZIP_FORMATS = new Set("zip xlsx xlsm docx pptx odt ods odp".split(" "));
const TAR_FORMATS = new Set(["tar", "tgz"]);

export const isArchiveFormat = (format: string) => ZIP_FORMATS.has(format) || TAR_FORMATS.has(format);

interface Entry {
  name: string;
  link?: string;
  data: Buffer;
}

function zipEntries(zip: Buffer, max: number): Entry[] | null {
  const end = zip.lastIndexOf(Buffer.from("PK\x05\x06", "latin1"));
  if (end < 0) return null;
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  if (count === 0xffff || at === 0xffffffff) return null; // ZIP64
  const entries: Entry[] = [];
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (zip.readUInt32LE(at) !== 0x02014b50) return null;
    const flags = zip.readUInt16LE(at + 8);
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.toString("utf8", at + 46, at + 46 + nameLength);
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    if (flags & 1 || size === 0xffffffff || local === 0xffffffff || zip.readUInt32LE(local) !== 0x04034b50) return null;
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    if (start + size > zip.length) return null;
    const raw = zip.subarray(start, start + size);
    if (method !== 0 && method !== 8) return null;
    const data = method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: max });
    if ((total += data.length) > max) return null;
    entries.push({ name, data });
  }
  return entries;
}

function tarEntries(tar: Buffer): Entry[] | null {
  const entries: Entry[] = [];
  for (let at = 0; at + 512 <= tar.length; ) {
    const header = tar.subarray(at, at + 512);
    if (header.every((b) => b === 0)) return entries;
    if (header.toString("latin1", 257, 262) !== "ustar") return null;
    const size = parseInt(header.toString("latin1", 124, 136).replace(/[\0 ]+$/, "") || "0", 8);
    // Tamanho negativo faria `at` não avançar: laço sem fim até estourar a memória.
    if (!Number.isInteger(size) || size < 0 || at + 512 + size > tar.length) return null;
    // Nome, prefixo (nome longo) e alvo de link também podem citar a pessoa.
    const field = (from: number, to: number) => header.toString("utf8", from, to).replace(/\0.*$/s, "");
    const prefix = field(345, 500);
    const name = prefix ? `${prefix}/${field(0, 100)}` : field(0, 100);
    entries.push({ name, link: field(157, 257), data: tar.subarray(at + 512, at + 512 + size) });
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return null; // sem o bloco final: arquivo truncado
}

const XML_CHAR_RE = /&#(x[0-9a-f]+|\d+);/gi;

/** XML parte um texto em vários elementos: a versão sem tags junta de volta. */
function xmlViews(text: string): string[] {
  const decoded = text.replace(XML_CHAR_RE, (whole, n: string) => {
    const code = n[0].toLowerCase() === "x" ? parseInt(n.slice(1), 16) : Number(n);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
  return [decoded, decoded.replace(/<[^<>]*>/g, "")];
}

/**
 * `skip`: entradas de mídia pura, que não são procuradas nem impedem a leitura.
 * `closed`: extensões que não se leem como texto, mesmo quando os bytes são UTF-8.
 */
export function archiveText(format: string, content: Buffer, max: number, skip: RegExp, closed: Set<string>): string | null {
  try {
    const bytes = content[0] === 0x1f && content[1] === 0x8b ? gunzipSync(content, { maxOutputLength: max }) : content;
    const entries = TAR_FORMATS.has(format) ? tarEntries(bytes) : zipEntries(bytes, max);
    if (!entries) return null;
    const parts: string[] = [];
    for (const { name, link, data } of entries) {
      parts.push(name);
      if (link) parts.push(link);
      if (skip.test(name)) continue;
      if (closed.has(name.slice(name.lastIndexOf(".") + 1).toLowerCase())) return null;
      if (!isUtf8(data) || data.includes(0)) return null;
      const text = data.toString("utf8");
      parts.push(...(/^\s*</.test(text) ? xmlViews(text) : [text])); // XML sem prólogo também
    }
    return parts.join("\n");
  } catch {
    return null; // corrompido ou maior que o limite
  }
}
