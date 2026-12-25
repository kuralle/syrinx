import { readFileSync } from "node:fs";

const utf8 = new TextDecoder();

function* fields(bytes) {
  let at = 0;
  const varint = () => {
    let value = 0n;
    for (let shift = 0n; ; shift += 7n) {
      const byte = bytes[at++];
      value |= BigInt(byte & 0x7f) << shift;
      if (byte < 0x80) return BigInt.asIntN(64, value);
    }
  };
  while (at < bytes.length) {
    const tag = Number(varint());
    const wire = tag & 7;
    if (wire === 0) yield [tag >> 3, varint()];
    else if (wire === 2) {
      const length = Number(varint());
      yield [tag >> 3, bytes.subarray(at, at + length)];
      at += length;
    } else if (wire === 5) {
      yield [tag >> 3, bytes.subarray(at, at + 4)];
      at += 4;
    } else if (wire === 1) {
      yield [tag >> 3, bytes.subarray(at, at + 8)];
      at += 8;
    } else throw new Error(`unsupported protobuf wire type ${wire}`);
  }
}

function integers(value) {
  if (typeof value === "bigint") return [Number(value)];
  const out = [];
  for (let at = 0; at < value.length; ) {
    let n = 0n;
    for (let shift = 0n; ; shift += 7n) {
      const byte = value[at++];
      n |= BigInt(byte & 0x7f) << shift;
      if (byte < 0x80) break;
    }
    out.push(Number(BigInt.asIntN(64, n)));
  }
  return out;
}

function tensor(bytes) {
  const out = { name: "", dims: [], type: 0, data: [] };
  let raw = null;
  for (const [id, value] of fields(bytes)) {
    if (id === 1) out.dims.push(...integers(value));
    else if (id === 2) out.type = Number(value);
    else if (id === 4) out.data.push(...new Float32Array(value.slice().buffer));
    else if (id === 7) out.data.push(...integers(value));
    else if (id === 8) out.name = utf8.decode(value);
    else if (id === 9) raw = value.slice().buffer;
  }
  if (raw && out.type === 1) out.data = new Float32Array(raw);
  if (raw && out.type === 7) out.data = Array.from(new BigInt64Array(raw), Number);
  return out;
}

function attribute(bytes) {
  const out = { name: "", value: null };
  const list = [];
  for (const [id, value] of fields(bytes)) {
    if (id === 1) out.name = utf8.decode(value);
    else if (id === 2) out.value = new DataView(value.slice().buffer).getFloat32(0, true);
    else if (id === 3) out.value = Number(value);
    else if (id === 4) out.value = utf8.decode(value);
    else if (id === 5) out.value = tensor(value);
    else if (id === 6) out.value = graph(value);
    else if (id === 8) list.push(...integers(value));
    else if (id === 9) list.push(utf8.decode(value));
  }
  if (list.length > 0) out.value = list;
  return out;
}

function node(bytes) {
  const out = { inputs: [], outputs: [], name: "", op: "", attributes: {} };
  for (const [id, value] of fields(bytes)) {
    if (id === 1) out.inputs.push(utf8.decode(value));
    else if (id === 2) out.outputs.push(utf8.decode(value));
    else if (id === 3) out.name = utf8.decode(value);
    else if (id === 4) out.op = utf8.decode(value);
    else if (id === 5) {
      const parsed = attribute(value);
      out.attributes[parsed.name] = parsed.value;
    }
  }
  return out;
}

function graph(bytes) {
  const out = { nodes: [], initializers: new Map() };
  for (const [id, value] of fields(bytes)) {
    if (id === 1) out.nodes.push(node(value));
    else if (id === 5) {
      const parsed = tensor(value);
      out.initializers.set(parsed.name, parsed);
    }
  }
  return out;
}

export function readOnnxGraph(path) {
  for (const [id, value] of fields(new Uint8Array(readFileSync(path)))) {
    if (id === 7) return graph(value);
  }
  throw new Error(`${path} has no graph`);
}
