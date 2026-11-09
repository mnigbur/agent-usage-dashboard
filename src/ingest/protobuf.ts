/**
 * A schema-less protobuf reader. Antigravity stores its records as protobuf with no published schema,
 * so fields are read by number and every message keeps all of its values per field.
 */
export type ProtoValue = bigint | Uint8Array;
export type ProtoMessage = Map<number, ProtoValue[]>;

const decoder = new TextDecoder("utf-8", { fatal: false });

function readVarint(buf: Uint8Array, pos: number): [bigint, number] {
  let result = 0n;
  let shift = 0n;
  while (pos < buf.length) {
    const byte = buf[pos++]!;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return [result, pos];
    shift += 7n;
    if (shift > 70n) break;
  }
  throw new Error("truncated varint");
}

/** Decodes one message level. Throws on bytes that are not a well-formed message. */
export function decode(buf: Uint8Array): ProtoMessage {
  const out: ProtoMessage = new Map();
  let pos = 0;
  while (pos < buf.length) {
    const [key, next] = readVarint(buf, pos);
    pos = next;
    const field = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (field === 0) throw new Error("field 0");
    let value: ProtoValue;
    if (wire === 0) [value, pos] = readVarint(buf, pos);
    else if (wire === 2) {
      const [len, start] = readVarint(buf, pos);
      const end = start + Number(len);
      if (end > buf.length) throw new Error("truncated bytes");
      value = buf.subarray(start, end);
      pos = end;
    } else if (wire === 1) {
      if (pos + 8 > buf.length) throw new Error("truncated fixed64");
      value = new DataView(buf.buffer, buf.byteOffset + pos, 8).getBigUint64(0, true);
      pos += 8;
    } else if (wire === 5) {
      if (pos + 4 > buf.length) throw new Error("truncated fixed32");
      value = BigInt(new DataView(buf.buffer, buf.byteOffset + pos, 4).getUint32(0, true));
      pos += 4;
    } else throw new Error(`unsupported wire type ${wire}`);
    const list = out.get(field);
    if (list) list.push(value);
    else out.set(field, [value]);
  }
  return out;
}

export function tryDecode(buf: Uint8Array | null | undefined): ProtoMessage | null {
  if (!buf || buf.length === 0) return null;
  try {
    return decode(buf);
  } catch {
    return null;
  }
}

/** Follows a path of field numbers through nested messages, taking the first value at each level. */
export function message(msg: ProtoMessage | null, ...path: number[]): ProtoMessage | null {
  let current = msg;
  for (const field of path) {
    const raw = current?.get(field)?.[0];
    if (!(raw instanceof Uint8Array)) return null;
    current = tryDecode(raw);
  }
  return current;
}

export function messages(msg: ProtoMessage | null, field: number): ProtoMessage[] {
  return (msg?.get(field) ?? []).flatMap((raw) => (raw instanceof Uint8Array ? [tryDecode(raw)].filter((m): m is ProtoMessage => m !== null) : []));
}

export function int(msg: ProtoMessage | null, field: number): number | null {
  const raw = msg?.get(field)?.[0];
  return typeof raw === "bigint" ? Number(raw) : null;
}

export function str(msg: ProtoMessage | null, field: number): string | null {
  const raw = msg?.get(field)?.[0];
  return raw instanceof Uint8Array ? decoder.decode(raw) : null;
}

/** A google.protobuf.Timestamp, as epoch milliseconds. */
export function timestamp(msg: ProtoMessage | null, field: number): number | null {
  const ts = message(msg, field);
  const seconds = int(ts, 1);
  if (seconds === null || seconds <= 0) return null;
  return seconds * 1000 + Math.floor((int(ts, 2) ?? 0) / 1e6);
}

/** Repeated {1: key, 2: value} string pairs, as a plain object. */
export function stringMap(msg: ProtoMessage | null, field: number): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of messages(msg, field)) {
    const key = str(entry, 1);
    if (key !== null) out[key] = str(entry, 2) ?? "";
  }
  return out;
}
