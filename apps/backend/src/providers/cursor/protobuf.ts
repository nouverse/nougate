/**
 * The protobuf and Connect framing Cursor's agent stream is spoken in, written by hand for the few messages it needs.
 *
 * Adapted from 9router (`open-sse/utils/cursorProtobuf.js`; decolua/9router, MIT, see NOTICE): a field is a tag and a
 * value, read back into a map of field number to values; `google.protobuf.Value` carries a tool's schema and a tool
 * call's arguments; a Connect frame is a flag byte and a length before the message. Where 9router drops the end of a
 * stream, the end-of-stream message is read as the Connect protocol defines it (connectrpc.com/docs/protocol), since
 * that is where a stream's error is said.
 */

import { gunzipSync } from 'node:zlib';

const VARINT = 0;
const FIXED64 = 1;
const LEN = 2;
const FIXED32 = 5;

/** Connect's frame flags: the message is gzip-compressed, or it is the end of the stream. */
const COMPRESSED = 0x01;
const END_STREAM = 0x02;

export type Fields = Map<number, { wireType: number; value: any }[]>;

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function varint(value: number): Uint8Array {
  const bytes: number[] = [];
  while (value >= 0x80) {
    bytes.push((value & 0x7f) | 0x80);
    value >>>= 7;
  }
  bytes.push(value & 0x7f);
  return new Uint8Array(bytes);
}

/** A length-delimited field: a string, or a message already encoded. */
export function bytesField(field: number, value: string | Uint8Array): Uint8Array {
  const data = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  return concat(varint((field << 3) | LEN), varint(data.length), data);
}

export function intField(field: number, value: number): Uint8Array {
  return concat(varint((field << 3) | VARINT), varint(value));
}

function doubleField(field: number, value: number): Uint8Array {
  const data = Buffer.alloc(8);
  data.writeDoubleLE(value);
  return concat(varint((field << 3) | FIXED64), data);
}

export const message = (...parts: Uint8Array[]) => concat(...parts);

function readVarint(buffer: Uint8Array, offset: number): [number, number] {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buffer.length) {
    const byte = buffer[pos++];
    result += (byte & 0x7f) * 2 ** shift;
    if (!(byte & 0x80)) break;
    shift += 7;
  }
  return [result, pos];
}

/** A message's fields, by number; a field that repeats keeps every value in order. */
export function decode(data: Uint8Array): Fields {
  const fields: Fields = new Map();
  let pos = 0;
  while (pos < data.length) {
    const [tag, afterTag] = readVarint(data, pos);
    const field = Math.floor(tag / 8);
    const wireType = tag & 7;
    let value: any;
    pos = afterTag;
    if (wireType === VARINT) [value, pos] = readVarint(data, pos);
    else if (wireType === LEN) {
      const [length, start] = readVarint(data, pos);
      value = data.subarray(start, start + length);
      pos = start + length;
    } else if (wireType === FIXED64) {
      value = data.subarray(pos, pos + 8);
      pos += 8;
    } else if (wireType === FIXED32) {
      value = data.subarray(pos, pos + 4);
      pos += 4;
    } else break;
    if (!fields.has(field)) fields.set(field, []);
    fields.get(field)!.push({ wireType, value });
  }
  return fields;
}

/** The first value of a length-delimited field, as bytes; empty when the field is absent. */
export function bytesOf(fields: Fields, field: number): Uint8Array {
  return fields.get(field)?.[0]?.value ?? new Uint8Array();
}

export function textOf(fields: Fields, field: number): string {
  return Buffer.from(bytesOf(fields, field)).toString('utf8');
}

/** One message in a Connect frame. */
export function frame(payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + payload.length);
  new DataView(out.buffer).setUint32(1, payload.length);
  out.set(payload, 5);
  return out;
}

export type Frame = { kind: 'message'; payload: Uint8Array } | { kind: 'end'; error?: { code: string; message: string } };

/** The whole frames at the start of `buffer`, and what is left of it. */
export function readFrames(buffer: Uint8Array): { frames: Frame[]; rest: Uint8Array } {
  const frames: Frame[] = [];
  let offset = 0;
  while (buffer.length - offset >= 5) {
    const flags = buffer[offset];
    const length = new DataView(buffer.buffer, buffer.byteOffset + offset + 1, 4).getUint32(0);
    if (buffer.length - offset < 5 + length) break;
    let payload = buffer.subarray(offset + 5, offset + 5 + length);
    offset += 5 + length;
    if (flags & COMPRESSED) payload = new Uint8Array(gunzipSync(payload));
    if (flags & END_STREAM) {
      let error: { code: string; message: string } | undefined;
      try {
        const end = JSON.parse(Buffer.from(payload).toString('utf8') || '{}');
        if (end?.error) error = { code: String(end.error.code ?? 'unknown'), message: String(end.error.message ?? '') };
      } catch {
        // An end message that is not JSON ends the stream all the same.
      }
      frames.push({ kind: 'end', error });
    } else frames.push({ kind: 'message', payload });
  }
  return { frames, rest: buffer.subarray(offset) };
}

/** A JS value as `google.protobuf.Value` (its body, without the outer tag). */
export function encodeValue(value: unknown): Uint8Array {
  if (value === null || value === undefined) return intField(1, 0);
  if (typeof value === 'boolean') return intField(4, value ? 1 : 0);
  if (typeof value === 'number') return doubleField(2, value);
  if (typeof value === 'string') return bytesField(3, value);
  if (Array.isArray(value)) return bytesField(6, concat(...value.map((item) => bytesField(1, encodeValue(item)))));
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).map(([key, item]) => bytesField(1, concat(bytesField(1, key), bytesField(2, encodeValue(item)))));
    return bytesField(5, concat(...entries));
  }
  return bytesField(3, String(value));
}

/** `google.protobuf.Value` read back into a JS value. */
export function decodeValue(bytes: Uint8Array): unknown {
  const fields = decode(bytes);
  if (fields.has(1)) return null;
  if (fields.has(4)) return fields.get(4)![0].value !== 0;
  if (fields.has(2)) return Buffer.from(bytesOf(fields, 2)).readDoubleLE(0);
  if (fields.has(3)) return textOf(fields, 3);
  if (fields.has(5)) {
    const result: Record<string, unknown> = {};
    for (const entry of decode(bytesOf(fields, 5)).get(1) ?? []) {
      const pair = decode(entry.value);
      const key = textOf(pair, 1);
      if (key) result[key] = decodeValue(bytesOf(pair, 2));
    }
    return result;
  }
  if (fields.has(6)) return (decode(bytesOf(fields, 6)).get(1) ?? []).map((item) => decodeValue(item.value));
  return null;
}
