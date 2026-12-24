// 无 schema 的 wire 查看器：数值仅表示 wire 层解释，不推断业务类型。
export const PROTOBUF_LIMITS = { maxBytes: 1024 * 1024, maxFields: 10000, maxDepth: 16 } as const;

export interface ProtobufOptions {
  tryNested?: boolean;
  maxBytes?: number;
  maxFields?: number;
  maxDepth?: number;
}

export interface ProtobufField {
  number: number;
  wireType: number;
  offset: number;
  byteLength: number;
  rawHex: string;
  unsigned?: string;
  signed?: string;
  zigzag?: string;
  float?: string;
  hex?: string;
  utf8?: string;
  nestedAttempt?: { fields?: ProtobufField[]; error?: string };
}

export class ProtobufError extends Error {
  readonly offset: number;
  readonly limit: boolean;

  constructor(message: string, offset: number, limit = false) {
    super(`${message}（字节偏移 ${offset}）`);
    this.name = "ProtobufError";
    this.offset = offset;
    this.limit = limit;
  }
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** 仅允许降低硬限制，避免调用方意外绕开资源预算。 */
function bounded(value: number | undefined, ceiling: number, name: string): number {
  if (value === undefined) return ceiling;
  if (!Number.isSafeInteger(value) || value < 0 || value > ceiling) throw new Error(`${name} 必须在 0 到 ${ceiling} 之间`);
  return value;
}

export function decodeProtobufInput(text: string, encoding: "hex" | "base64"): Uint8Array {
  // 在移除空白或分配解码缓冲区之前限制文本大小。
  if (text.length > PROTOBUF_LIMITS.maxBytes * 4) throw new Error("输入文本超过大小限制");
  const compact = text.replace(/\s/g, "");
  if (encoding === "hex") {
    if (!/^(?:[0-9a-fA-F]{2})*$/.test(compact)) throw new Error("Hex 必须是完整的十六进制字节对（可含空白）");
    if (compact.length / 2 > PROTOBUF_LIMITS.maxBytes) throw new Error("输入超过 1 MiB 限制");
    return Uint8Array.from(compact.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
  }
  // 标准 Base64，要求完整 padding；拒绝错误 padding 和非规范尾位。
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(compact)) {
    throw new Error("Base64 格式无效（使用标准字母表和完整 = 填充）");
  }
  const length = compact.length / 4 * 3 - (compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0);
  if (length > PROTOBUF_LIMITS.maxBytes) throw new Error("输入超过 1 MiB 限制");
  const decoded = atob(compact);
  if (btoa(decoded) !== compact) throw new Error("Base64 尾部填充位无效");
  return Uint8Array.from(decoded, (char) => char.charCodeAt(0));
}

export function parseProtobuf(bytes: Uint8Array, options: ProtobufOptions = {}): ProtobufField[] {
  const maxBytes = bounded(options.maxBytes, PROTOBUF_LIMITS.maxBytes, "maxBytes");
  const maxFields = bounded(options.maxFields, PROTOBUF_LIMITS.maxFields, "maxFields");
  const maxDepth = bounded(options.maxDepth, PROTOBUF_LIMITS.maxDepth, "maxDepth");
  if (bytes.length > maxBytes) throw new ProtobufError("输入超过大小限制", 0, true);
  let fieldCount = 0;
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

  function message(start: number, end: number, depth: number): ProtobufField[] {
    if (depth > maxDepth) throw new ProtobufError("嵌套深度超过限制", start, true);
    let cursor = start;
    const fields: ProtobufField[] = [];
    function need(length: number): void {
      if (length > end - cursor) throw new ProtobufError("字段数据截断", cursor);
    }
    function varint(): bigint {
      let value = 0n;
      const offset = cursor;
      for (let index = 0; index < 10; index += 1) {
        need(1);
        const byte = bytes[cursor++]!;
        if (index === 9 && byte > 1) throw new ProtobufError("varint 超过 64 位或超过 10 字节", offset);
        value |= BigInt(byte & 127) << BigInt(index * 7);
        if ((byte & 128) === 0) return value;
      }
      throw new ProtobufError("varint 超过 10 字节", offset);
    }
    while (cursor < end) {
      if (++fieldCount > maxFields) throw new ProtobufError("字段数超过限制（含嵌套尝试）", cursor, true);
      const offset = cursor;
      const tag = varint();
      const number = tag >> 3n;
      if (number < 1n || number > 536870911n) throw new ProtobufError("字段号必须在 1 到 536870911 之间", offset);
      const wireType = Number(tag & 7n);
      const field: ProtobufField = { number: Number(number), wireType, offset, byteLength: 0, rawHex: "" };
      if (wireType === 0) {
        const value = varint();
        field.unsigned = value.toString();
        field.signed = BigInt.asIntN(64, value).toString();
        field.zigzag = ((value >> 1n) ^ -(value & 1n)).toString();
      } else if (wireType === 1 || wireType === 5) {
        const width = wireType === 1 ? 8 : 4;
        need(width);
        const view = new DataView(bytes.buffer, bytes.byteOffset + cursor, width);
        const value = width === 8 ? view.getBigUint64(0, true) : BigInt(view.getUint32(0, true));
        field.unsigned = value.toString();
        field.signed = BigInt.asIntN(width * 8, value).toString();
        // 字符串也能忠实保留 NaN、Infinity 和负零，JSON 不会改成 null。
        const floating = width === 8 ? view.getFloat64(0, true) : view.getFloat32(0, true);
        field.float = Object.is(floating, -0) ? "-0" : String(floating);
        cursor += width;
      } else if (wireType === 2) {
        const length = varint();
        if (length > BigInt(end - cursor)) throw new ProtobufError("length-delimited 长度超出剩余数据", cursor);
        const payloadStart = cursor;
        cursor += Number(length);
        const payload = bytes.subarray(payloadStart, cursor);
        field.hex = toHex(payload);
        try { field.utf8 = utf8.decode(payload); } catch { /* 非合法 UTF-8，仅显示 hex。 */ }
        if (options.tryNested) {
          try {
            field.nestedAttempt = { fields: message(payloadStart, cursor, depth + 1) };
          } catch (error) {
            if (!(error instanceof ProtobufError) || error.limit) throw error;
            field.nestedAttempt = { error: error.message };
          }
        }
      } else if (wireType === 3 || wireType === 4) {
        throw new ProtobufError("不支持 group（wire type 3/4）；已受控拒绝，不跳过内容", offset);
      } else {
        throw new ProtobufError(`无效 wire type ${wireType}`, offset);
      }
      field.byteLength = cursor - offset;
      field.rawHex = toHex(bytes.subarray(offset, cursor));
      fields.push(field);
    }
    return fields;
  }
  return message(0, bytes.length, 0);
}
