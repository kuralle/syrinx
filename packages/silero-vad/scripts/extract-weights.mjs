import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readOnnxGraph } from "./onnx-reader.mjs";

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const LANES = 4;
const PREFIX = "If_0_then_branch__Inline_0__";

const root = readOnnxGraph(at("../models/silero_vad.onnx"));
const branch = root.nodes.find((node) => node.op === "If").attributes.then_branch;
const byOutput = new Map(branch.nodes.flatMap((node) => node.outputs.map((output) => [output, node])));

function weight(name, dims) {
  const { value } = byOutput.get(`${PREFIX}${name}`).attributes;
  expectEqual(`${name} dims`, value.dims, dims);
  return value.data;
}

function expectEqual(label, actual, expected) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function expectConv(name, kernel, stride, pad) {
  const { attributes } = byOutput.get(`${PREFIX}${name}`);
  expectEqual(
    name,
    [attributes.kernel_shape, attributes.strides, attributes.pads, attributes.dilations, attributes.group],
    [[kernel], [stride], [pad, pad], [1], 1],
  );
}

function channelsLast(data, outputs, inputs, kernel) {
  const padded = Math.ceil(inputs / LANES) * LANES;
  const out = new Float32Array(outputs * kernel * padded);
  for (let o = 0; o < outputs; o += 1) {
    for (let i = 0; i < inputs; i += 1) {
      for (let k = 0; k < kernel; k += 1) {
        out[(o * kernel + k) * padded + i] = data[(o * inputs + i) * kernel + k];
      }
    }
  }
  return out;
}

expectEqual("right reflect pad", Array.from(byOutput.get(`${PREFIX}/stft/padding/Constant_1_output_0`).attributes.value.data), [0, 64]);
expectConv("/stft/Conv_output_0", 256, 128, 0);

const tensors = [weight("stft.forward_basis_buffer", [258, 1, 256])];
for (const [index, inputs, outputs, stride] of [[0, 129, 128, 1], [1, 128, 64, 2], [2, 64, 64, 2], [3, 64, 128, 1]]) {
  expectConv(`/encoder/${index}/reparam_conv/Conv_output_0`, 3, stride, 1);
  tensors.push(channelsLast(weight(`encoder.${index}.reparam_conv.weight`, [outputs, inputs, 3]), outputs, inputs, 3));
  tensors.push(weight(`encoder.${index}.reparam_conv.bias`, [outputs]));
}
tensors.push(weight("decoder.rnn.weight_ih", [512, 128]));
tensors.push(weight("decoder.rnn.weight_hh", [512, 128]));
tensors.push(weight("decoder.rnn.bias_ih", [512]));
tensors.push(weight("decoder.rnn.bias_hh", [512]));
tensors.push(weight("decoder.decoder.2.weight", [1, 128, 1]));
tensors.push(weight("decoder.decoder.2.bias", [1]));

const floats = tensors.reduce((total, data) => total + data.length, 0);
const bytes = new DataView(new ArrayBuffer(floats * 4));
let offset = 0;
for (const data of tensors) {
  for (const value of data) {
    bytes.setFloat32(offset, value, true);
    offset += 4;
  }
}
writeFileSync(at("../rust/src/weights.bin"), new Uint8Array(bytes.buffer));
console.log(`weights.bin: ${floats} f32, ${offset} bytes`);
