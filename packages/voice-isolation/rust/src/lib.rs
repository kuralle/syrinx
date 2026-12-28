//! Nearfield v2.3.1 "fast" (Apache-2.0, see wasm/NOTICE) as a streaming filter: 128 samples in, 128 cleaned samples out.
//! The weights are 8-bit. Activations are 7-bit and stored as 1..=127, so that a sum of products fits 16 bits on every processor.
use core::arch::wasm32::*;

const HOP: usize = 128;
const FFT: usize = 512;
const BINS: usize = 257;
const LOOK: usize = 2;
const BLOCKS: usize = 4;
const BANDS: usize = 64;
const PHONE_BANDS: usize = 48; // the bands below 4 kHz
const PHONE_BINS: usize = 128;
const ABOVE_PHONE: usize = 160; // 5 kHz, past what an 8 kHz resampler leaves behind
const WIDE: usize = 64;
const DEEP: usize = 128;
const OUT: usize = 32;

const INPUTS_PER_SUM: usize = 64;
const ZERO: i32 = 64;
const LARGEST: f32 = 63.0;

const QUIET: f32 = 2.4e-7; // mean square, -66 dBFS
const QUIET_HOPS: usize = 6; // the spectra the model would look at are then all quiet
const NARROW: f32 = 1e-4; // energy above 4 kHz against energy below it
const ROUNDING: f32 = 1e-4; // energy above 4 kHz that is only 16-bit rounding noise
const NARROW_HOPS: usize = 250;
const REFRESH: usize = 16; // on a phone line, the upper bands are updated this often

type V = v128;

#[inline(always)]
fn splat(x: f32) -> V {
    f32x4_splat(x)
}
#[inline(always)]
fn mla(a: V, b: V, c: V) -> V {
    f32x4_relaxed_madd(a, b, c)
}
#[inline(always)]
unsafe fn ld(p: *const f32) -> V {
    v128_load(p as *const V)
}
#[inline(always)]
unsafe fn st(p: *mut f32, v: V) {
    v128_store(p as *mut V, v)
}
#[inline(always)]
fn sum(v: V) -> f32 {
    f32x4_extract_lane::<0>(v) + f32x4_extract_lane::<1>(v) + f32x4_extract_lane::<2>(v) + f32x4_extract_lane::<3>(v)
}
#[inline(always)]
fn poly<const N: usize>(x: V, coefficients: [f32; N]) -> V {
    let mut p = splat(coefficients[0]);
    for c in &coefficients[1..] {
        p = mla(p, x, splat(*c));
    }
    p
}
/// 7/6 Pade approximant, within 1e-4
#[inline(always)]
fn tanh(x: V) -> V {
    let q = f32x4_mul(x, x);
    let n = f32x4_mul(x, poly(q, [1.0, 378.0, 17325.0, 135135.0]));
    let d = poly(q, [28.0, 3150.0, 62370.0, 135135.0]);
    f32x4_pmax(splat(-1.0), f32x4_pmin(splat(1.0), f32x4_div(n, d)))
}
#[inline(always)]
fn sigmoid(x: V) -> V {
    mla(tanh(f32x4_mul(x, splat(0.5))), splat(0.5), splat(0.5))
}
#[inline(always)]
fn exp(x: V) -> V {
    let x = f32x4_pmax(x, splat(-87.0));
    let n = f32x4_nearest(f32x4_mul(x, splat(core::f32::consts::LOG2_E)));
    let r = mla(n, splat(-1.428_606_8e-6), mla(n, splat(-0.693_145_75), x));
    let p = poly(r, [1.388_888_9e-3, 8.333_333e-3, 4.166_666_7e-2, 1.666_666_7e-1, 0.5, 1.0, 1.0]);
    f32x4_mul(p, i32x4_shl(i32x4_add(i32x4_trunc_sat_f32x4(n), i32x4_splat(127)), 23))
}
#[inline(always)]
fn gelu(x: V) -> V {
    let a = f32x4_mul(f32x4_abs(x), splat(core::f32::consts::FRAC_1_SQRT_2));
    let t = f32x4_div(splat(1.0), mla(a, splat(0.327_591_1), splat(1.0)));
    let p = poly(t, [1.061_405_4, -1.453_152, 1.421_413_7, -0.284_496_74, 0.254_829_6]);
    let erf = f32x4_sub(splat(1.0), f32x4_mul(f32x4_mul(p, t), exp(f32x4_neg(f32x4_mul(a, a)))));
    f32x4_mul(splat(0.5), mla(f32x4_abs(x), erf, x))
}

struct Reader<'a>(&'a [u8]);
impl Reader<'_> {
    fn bytes(&mut self, n: usize) -> &[u8] {
        let (head, tail) = self.0.split_at(n);
        self.0 = tail;
        head
    }
    fn floats(&mut self, n: usize) -> Vec<f32> {
        self.bytes(n * 4).chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect()
    }
}

/// Rows of 7-bit activations, each with its own scale.
struct Activations {
    values: Vec<u8>,
    scale: Vec<f32>,
}
impl Activations {
    fn new() -> Self {
        Activations { values: vec![0; BANDS * DEEP], scale: vec![0.0; BANDS] }
    }
    unsafe fn set(&mut self, x: *const f32, rows: usize, width: usize) {
        for r in 0..rows {
            let x = x.add(r * width);
            let mut m = splat(1e-9);
            for i in (0..width).step_by(4) {
                m = f32x4_pmax(m, f32x4_abs(ld(x.add(i))));
            }
            let m = i32x4_shuffle::<0, 1, 4, 5>(f32x4_pmax(m, i64x2_shuffle::<1, 0>(m, m)), m);
            let m = f32x4_extract_lane::<0>(m).max(f32x4_extract_lane::<1>(m));
            self.scale[r] = m;
            let k = splat(LARGEST / m);
            let q = |i: usize| i32x4_add(i32x4_trunc_sat_f32x4(f32x4_nearest(f32x4_mul(ld(x.add(i)), k))), i32x4_splat(ZERO));
            for i in (0..width).step_by(16) {
                let v = i8x16_narrow_i16x8(i16x8_narrow_i32x4(q(i), q(i + 4)), i16x8_narrow_i32x4(q(i + 8), q(i + 12)));
                v128_store(self.values.as_mut_ptr().add(r * width + i) as *mut V, v);
            }
        }
    }
}

/// weights: [8 outputs][4 inputs][output][input]
struct Matrix {
    inputs: usize,
    outputs: usize,
    weights: Vec<i8>,
    scale: Vec<f32>,
    offset: Vec<i16>,
}
impl Matrix {
    fn read(r: &mut Reader, outputs: usize, inputs: usize) -> Self {
        let scale = r.floats(outputs);
        let source = r.bytes(outputs * inputs);
        let sums = inputs / INPUTS_PER_SUM;
        let (mut weights, mut offset) = (vec![0i8; outputs * inputs], vec![0i16; outputs * 2 * sums]);
        for o in 0..outputs {
            for i in 0..inputs {
                let v = source[o * inputs + i] as i8;
                weights[(o / 8) * inputs * 8 + (i / 4) * 32 + (o % 8) * 4 + i % 4] = v;
                let lane = &mut offset[(o / 4) * 8 * sums + (i / INPUTS_PER_SUM) * 8 + (o % 4) * 2 + (i % 4) / 2];
                *lane = lane.wrapping_sub(ZERO as i16 * v as i16);
            }
        }
        Matrix { inputs, outputs, weights, scale, offset }
    }
    #[inline(always)]
    unsafe fn start(&self, output: usize, part: usize) -> V {
        v128_load(self.offset.as_ptr().add(output / 4 * 8 * (self.inputs / INPUTS_PER_SUM) + part * 8) as *const V)
    }
    #[inline(always)]
    unsafe fn finish(&self, total: V, output: usize, scale: V, onto: V, y: *mut f32) {
        let v = f32x4_convert_i32x4(i32x4_extadd_pairwise_i16x8(total));
        st(y.add(output), mla(v, f32x4_mul(scale, ld(self.scale.as_ptr().add(output))), onto));
    }
    unsafe fn rows(&self, x: &Activations, rows: usize, bias: *const f32, y: *mut f32) {
        for r in (0..rows).step_by(4) {
            for panel in 0..self.outputs / 8 {
                for part in 0..self.inputs / INPUTS_PER_SUM {
                    let mut w = self.weights.as_ptr().add((panel * self.inputs + part * INPUTS_PER_SUM) * 8) as *const V;
                    let mut q = x.values.as_ptr().add(r * self.inputs + part * INPUTS_PER_SUM) as *const u32;
                    let mut totals = [[self.start(panel * 8, part), self.start(panel * 8 + 4, part)]; 4];
                    for _ in 0..INPUTS_PER_SUM / 4 {
                        let (w0, w1) = (v128_load(w), v128_load(w.add(1)));
                        for k in 0..4 {
                            let v = v128_load32_splat(q.add(k * self.inputs / 4));
                            totals[k][0] = i16x8_add(totals[k][0], i16x8_relaxed_dot_i8x16_i7x16(w0, v));
                            totals[k][1] = i16x8_add(totals[k][1], i16x8_relaxed_dot_i8x16_i7x16(w1, v));
                        }
                        w = w.add(2);
                        q = q.add(1);
                    }
                    for k in 0..4 {
                        let y = y.add((r + k) * self.outputs);
                        for half in 0..2 {
                            let o = panel * 8 + half * 4;
                            let onto = if part == 0 { ld(bias.add(o)) } else { ld(y.add(o)) };
                            self.finish(totals[k][half], o, splat(x.scale[r + k]), onto, y);
                        }
                    }
                }
            }
        }
    }
    /// One row of 64 inputs.
    unsafe fn row(&self, x: &Activations, bias: *const f32, y: *mut f32) {
        for panel in (0..self.outputs / 8).step_by(4) {
            let w = (self.weights.as_ptr() as *const V).add(panel * 32);
            let q = x.values.as_ptr() as *const u32;
            let mut totals = [i32x4_splat(0); 8];
            for (k, total) in totals.iter_mut().enumerate() {
                *total = self.start(panel * 8 + k * 4, 0);
            }
            for i in 0..INPUTS_PER_SUM / 4 {
                let v = v128_load32_splat(q.add(i));
                for k in 0..8 {
                    totals[k] = i16x8_add(totals[k], i16x8_relaxed_dot_i8x16_i7x16(v128_load(w.add((k / 2) * 32 + i * 2 + (k & 1))), v));
                }
            }
            for (k, total) in totals.iter().enumerate() {
                let o = panel * 8 + k * 4;
                self.finish(*total, o, splat(x.scale[0]), ld(bias.add(o)), y);
            }
        }
    }
}

struct Linear {
    weights: Matrix,
    bias: Vec<f32>,
}
struct Norm {
    gain: Vec<f32>,
    bias: Vec<f32>,
}
impl Norm {
    fn read(r: &mut Reader) -> Self {
        Norm { gain: r.floats(WIDE), bias: r.floats(WIDE) }
    }
    unsafe fn apply(&self, x: &[f32], y: &mut [f32], bands: usize) {
        for b in 0..bands {
            let (x, y) = (x.as_ptr().add(b * WIDE), y.as_mut_ptr().add(b * WIDE));
            let mut total = splat(0.0);
            for i in (0..WIDE).step_by(4) {
                total = f32x4_add(total, ld(x.add(i)));
            }
            let mean = splat(sum(total) / WIDE as f32);
            let mut spread = splat(0.0);
            for i in (0..WIDE).step_by(4) {
                let d = f32x4_sub(ld(x.add(i)), mean);
                spread = mla(d, d, spread);
            }
            let g = splat(1.0 / (sum(spread) / WIDE as f32 + 1e-5).sqrt());
            for i in (0..WIDE).step_by(4) {
                let v = f32x4_mul(f32x4_sub(ld(x.add(i)), mean), g);
                st(y.add(i), mla(v, ld(self.gain.as_ptr().add(i)), ld(self.bias.as_ptr().add(i))));
            }
        }
    }
}
struct Gru {
    input: Matrix,
    memory: Matrix,
    input_bias: Vec<f32>,
    memory_bias: Vec<f32>,
}
impl Gru {
    fn read(r: &mut Reader, width: usize) -> Self {
        let (input, memory) = (Matrix::read(r, 3 * width, WIDE), Matrix::read(r, 3 * width, width));
        Gru { input, memory, input_bias: r.floats(3 * width), memory_bias: r.floats(3 * width) }
    }
    /// x and m hold the update gate, the reset gate and the candidate.
    #[inline(always)]
    unsafe fn step(x: *const f32, m: *const f32, before: *const f32, after: *mut f32, width: usize) {
        for i in (0..width).step_by(4) {
            let keep = sigmoid(f32x4_add(ld(x.add(i)), ld(m.add(i))));
            let reset = sigmoid(f32x4_add(ld(x.add(width + i)), ld(m.add(width + i))));
            let new = tanh(mla(reset, ld(m.add(2 * width + i)), ld(x.add(2 * width + i))));
            st(after.add(i), mla(keep, f32x4_sub(ld(before.add(i)), new), new));
        }
    }
}
struct Block {
    across_norm: Norm,
    up: Gru,
    down: Gru,
    across_out: Linear,
    time_norm: Norm,
    time: Gru,
    time_out: Linear,
}
struct Encoder {
    taps: Vec<f32>, // [tap][channel][64]
    bias: Vec<f32>,
}
struct Group {
    first_bin: usize,
    first_band: usize,
    taps: usize,
    stride: usize,
    pad: usize,
    bands: usize,
}
impl Group {
    fn bins(&self) -> usize {
        self.bands * self.stride
    }
    fn bin(&self, band: usize, tap: usize) -> Option<usize> {
        (band * self.stride + tap).checked_sub(self.pad).filter(|bin| *bin < self.bins())
    }
}
const GROUPS: [Group; 3] = [
    Group { first_bin: 0, first_band: 0, taps: 4, stride: 2, pad: 1, bands: 32 },
    Group { first_bin: 64, first_band: 32, taps: 8, stride: 4, pad: 2, bands: 16 },
    Group { first_bin: 128, first_band: PHONE_BANDS, taps: 16, stride: 8, pad: 4, bands: 16 },
];

pub struct Model {
    encoders: Vec<Encoder>,
    blocks: Vec<Block>,
    decoders: Vec<Linear>,
    mask: Vec<f32>,
    mask_bias: Vec<f32>,
    window: Vec<f32>,
    turns: Vec<(f32, f32)>,
    tilt: Vec<f32>,
    work: Work,
}
struct Work {
    x: Vec<f32>,
    normed: Vec<f32>,
    gates_in: Vec<f32>,
    gates_memory: Vec<f32>,
    both_ways: Vec<f32>,
    added: Vec<f32>,
    bins: Vec<f32>,
    small_in: Activations,
    small_memory: Activations,
}

type Spectrum = [(f32, f32); BINS];

impl Model {
    fn read(data: &[u8]) -> Self {
        let r = &mut Reader(data);
        let linear = |r: &mut Reader, outputs, inputs, bias| Linear { weights: Matrix::read(r, outputs, inputs), bias: r.floats(bias) };
        let encoders = GROUPS.iter().map(|g| Encoder { taps: r.floats(g.taps * 3 * WIDE), bias: r.floats(WIDE) }).collect();
        let blocks = (0..BLOCKS)
            .map(|_| Block {
                across_norm: Norm::read(r),
                up: Gru::read(r, WIDE),
                down: Gru::read(r, WIDE),
                across_out: linear(r, WIDE, 2 * WIDE, WIDE),
                time_norm: Norm::read(r),
                time: Gru::read(r, DEEP),
                time_out: linear(r, WIDE, DEEP, WIDE),
            })
            .collect();
        let decoders = GROUPS.iter().map(|g| linear(r, g.taps * OUT, WIDE, OUT)).collect();
        let turn = |i: usize| -> (f32, f32) { (-core::f32::consts::TAU * i as f32 / FFT as f32).sin_cos() };
        Model {
            encoders,
            blocks,
            decoders,
            mask: r.floats(2 * OUT),
            mask_bias: r.floats(2),
            window: (0..FFT).map(|i| 0.5 - 0.5 * turn(i).1).collect(),
            tilt: (0..BINS).map(|i| power_of_ten(TILT_DB * ((i as f32 * 31.25 - 3000.0) / 2000.0).clamp(0.0, 1.0))).collect(),
            turns: (0..FFT / 2).map(|i| (turn(i).1, turn(i).0)).collect(),
            work: Work {
                x: vec![0.0; BANDS * WIDE],
                normed: vec![0.0; BANDS * WIDE],
                gates_in: vec![0.0; BANDS * 3 * DEEP],
                gates_memory: vec![0.0; BANDS * 3 * DEEP],
                both_ways: vec![0.0; BANDS * 2 * WIDE],
                added: vec![0.0; BANDS * WIDE],
                bins: vec![0.0; 2 * PHONE_BINS * OUT],
                small_in: Activations::new(),
                small_memory: Activations::new(),
            },
        }
    }

    fn fourier(&self, v: &mut [(f32, f32); FFT]) {
        let bits = FFT.trailing_zeros();
        for i in 0..FFT {
            let j = i.reverse_bits() >> (usize::BITS - bits);
            if i < j {
                v.swap(i, j);
            }
        }
        let mut half = 1;
        while half < FFT {
            for start in (0..FFT).step_by(2 * half) {
                for k in 0..half {
                    let (c, s) = self.turns[k * (FFT / 2 / half)];
                    let (a, b) = (v[start + k], v[start + k + half]);
                    let t = (b.0 * c - b.1 * s, b.0 * s + b.1 * c);
                    v[start + k] = (a.0 + t.0, a.1 + t.1);
                    v[start + k + half] = (a.0 - t.0, a.1 - t.1);
                }
            }
            half *= 2;
        }
    }

    unsafe fn encode(&mut self, heard: &Spectrum, bands: usize) {
        let mut inputs = [[0f32; 3]; 2 * PHONE_BINS];
        for (input, (re, im)) in inputs.iter_mut().zip(heard) {
            let size = (re * re + im * im).sqrt().max(1e-8);
            let soft = size.powf(0.3);
            *input = [re / size * soft, im / size * soft, soft];
        }
        for (g, encoder) in GROUPS.iter().zip(&self.encoders).filter(|(g, _)| g.first_band < bands) {
            for o in 0..g.bands {
                let mut totals = [splat(0.0); WIDE / 4];
                for (i, total) in totals.iter_mut().enumerate() {
                    *total = ld(encoder.bias.as_ptr().add(i * 4));
                }
                for tap in 0..g.taps {
                    let Some(bin) = g.bin(o, tap) else { continue };
                    for channel in 0..3 {
                        let v = splat(inputs[g.first_bin + bin][channel]);
                        let w = encoder.taps.as_ptr().add((tap * 3 + channel) * WIDE);
                        for (i, total) in totals.iter_mut().enumerate() {
                            *total = mla(v, ld(w.add(i * 4)), *total);
                        }
                    }
                }
                for (i, total) in totals.iter().enumerate() {
                    st(self.work.x.as_mut_ptr().add((g.first_band + o) * WIDE + i * 4), *total);
                }
            }
        }
    }

    unsafe fn think(&mut self, memory: &mut Memory, bands: usize) {
        let w = &mut self.work;
        for (block, (deep, above)) in self.blocks.iter().zip(memory.deep.iter_mut().zip(memory.above.iter_mut())) {
            block.across_norm.apply(&w.x, &mut w.normed, bands);
            w.small_in.set(w.normed.as_ptr(), bands, WIDE);
            for (side, gru) in [&block.up, &block.down].into_iter().enumerate() {
                gru.input.rows(&w.small_in, bands, gru.input_bias.as_ptr(), w.gates_in.as_mut_ptr());
                let mut carried = if side == 1 && bands < BANDS { *above } else { [0.0; WIDE] };
                for k in 0..bands {
                    let band = if side == 0 { k } else { bands - 1 - k };
                    w.small_memory.set(carried.as_ptr(), 1, WIDE);
                    gru.memory.row(&w.small_memory, gru.memory_bias.as_ptr(), w.gates_memory.as_mut_ptr());
                    Gru::step(w.gates_in.as_ptr().add(band * 3 * WIDE), w.gates_memory.as_ptr(), carried.as_ptr(), carried.as_mut_ptr(), WIDE);
                    w.both_ways[(2 * band + side) * WIDE..][..WIDE].copy_from_slice(&carried);
                    if side == 1 && band == PHONE_BANDS {
                        *above = carried;
                    }
                }
            }
            w.small_memory.set(w.both_ways.as_ptr(), bands, 2 * WIDE);
            block.across_out.weights.rows(&w.small_memory, bands, block.across_out.bias.as_ptr(), w.added.as_mut_ptr());
            add(&mut w.x[..bands * WIDE], &w.added);

            block.time_norm.apply(&w.x, &mut w.normed, bands);
            w.small_in.set(w.normed.as_ptr(), bands, WIDE);
            w.small_memory.set(deep.as_ptr(), bands, DEEP);
            block.time.input.rows(&w.small_in, bands, block.time.input_bias.as_ptr(), w.gates_in.as_mut_ptr());
            block.time.memory.rows(&w.small_memory, bands, block.time.memory_bias.as_ptr(), w.gates_memory.as_mut_ptr());
            for band in 0..bands {
                let (gates, own) = (band * 3 * DEEP, deep.as_mut_ptr().add(band * DEEP));
                Gru::step(w.gates_in.as_ptr().add(gates), w.gates_memory.as_ptr().add(gates), own, own, DEEP);
            }
            w.small_memory.set(deep.as_ptr(), bands, DEEP);
            block.time_out.weights.rows(&w.small_memory, bands, block.time_out.bias.as_ptr(), w.added.as_mut_ptr());
            add(&mut w.x[..bands * WIDE], &w.added);
        }
    }

    unsafe fn decode(&mut self, spectrum: &Spectrum, bands: usize) -> Spectrum {
        let w = &mut self.work;
        const NOTHING: [f32; 16 * OUT] = [0.0; 16 * OUT];
        for (g, decoder) in GROUPS.iter().zip(&self.decoders).filter(|(g, _)| g.first_band < bands) {
            for bin in 0..g.bins() {
                w.bins[(g.first_bin + bin) * OUT..][..OUT].copy_from_slice(&decoder.bias);
            }
            w.small_in.set(w.x.as_ptr().add(g.first_band * WIDE), g.bands, WIDE);
            decoder.weights.rows(&w.small_in, g.bands, NOTHING.as_ptr(), w.gates_in.as_mut_ptr());
            for band in 0..g.bands {
                for tap in 0..g.taps {
                    let Some(bin) = g.bin(band, tap) else { continue };
                    add(&mut w.bins[(g.first_bin + bin) * OUT..][..OUT], &w.gates_in[(band * g.taps + tap) * OUT..]);
                }
            }
        }
        let mut clean = [(0f32, 0f32); BINS];
        let mut mask = (0f32, 0f32);
        for bin in 0..if bands < BANDS { PHONE_BINS } else { BINS } {
            if bin < BINS - 1 {
                let (mut re, mut im) = (splat(0.0), splat(0.0));
                for i in (0..OUT).step_by(4) {
                    let v = gelu(ld(w.bins.as_ptr().add(bin * OUT + i)));
                    re = mla(v, ld(self.mask.as_ptr().add(i)), re);
                    im = mla(v, ld(self.mask.as_ptr().add(OUT + i)), im);
                }
                mask = (sum(re) + self.mask_bias[0], sum(im) + self.mask_bias[1]);
            }
            let size = (mask.0 * mask.0 + mask.1 * mask.1).sqrt().max(1e-8);
            let k = 2.0 * (size / 2.0).tanh() / size;
            let ((re, im), (a, b)) = ((mask.0 * k, mask.1 * k), spectrum[bin]);
            clean[bin] = (a * re - b * im, a * im + b * re);
        }
        clean
    }
}

#[inline(always)]
unsafe fn add(to: &mut [f32], more: &[f32]) {
    for i in (0..to.len()).step_by(4) {
        st(to.as_mut_ptr().add(i), f32x4_add(ld(to.as_ptr().add(i)), ld(more.as_ptr().add(i))));
    }
}

/// Nearfield's own finishing steps: leftovers removed, pauses turned down, the level evened out.
struct Finish {
    before: [f32; BINS + 2], // share of each frequency kept in the last frame, with its edges repeated
    loudest: f32,
    gate: f32,
    hold: u32,
    level: f32,
    gain: f32,
}
const TILT_DB: f32 = -5.0; // above 5 kHz, easing in from 3 kHz
const PAUSE_DB: f32 = 18.0;
const LEVEL_DB: f32 = -18.0;
const HOLD_HOPS: u32 = 12;

fn power_of_ten(db: f32) -> f32 {
    10f32.powf(db / 20.0)
}

impl Finish {
    fn new() -> Self {
        Finish { before: [0.0; BINS + 2], loudest: -60.0, gate: 1.0, hold: 0, level: -26.0, gain: 1.0 }
    }

    fn spectrum(&mut self, tilt: &[f32], clean: &mut Spectrum, heard: &Spectrum) {
        let size = |(re, im): (f32, f32)| (re * re + im * im).sqrt();
        let mut now = [0f32; BINS + 2];
        for i in 0..BINS {
            now[i + 1] = (size(clean[i]) / (size(heard[i]) + 1e-9)).min(2.0);
        }
        now[0] = now[1];
        now[BINS + 1] = now[BINS];
        let mut energy = 0.0;
        for i in 0..BINS {
            let near = now[i].max(now[i + 2]).max(self.before[i]).max(self.before[i + 1]).max(self.before[i + 2]);
            let most = near * 1.5 + 0.03;
            let k = if now[i + 1] > most { tilt[i] * most / now[i + 1] } else { tilt[i] };
            clean[i] = (clean[i].0 * k, clean[i].1 * k);
            energy += clean[i].0 * clean[i].0 + clean[i].1 * clean[i].1;
        }
        self.before = now;

        let db = 10.0 * (energy / (FFT * FFT) as f32 / 0.1875 + 1e-12).log10();
        self.loudest = if db > self.loudest { db } else { self.loudest - 0.004 };
        let speech = (self.loudest - 32.0).max(-70.0);
        let mut want = 1.0;
        if db >= speech {
            self.hold = HOLD_HOPS;
        } else if self.hold > 0 {
            self.hold -= 1;
        } else {
            want = power_of_ten((db - speech).max(-PAUSE_DB));
        }
        const RELEASE: f32 = 0.904_837_4; // 80 ms
        self.gate = if want >= self.gate { want } else { self.gate * RELEASE + want * (1.0 - RELEASE) };
        for v in clean.iter_mut() {
            *v = (v.0 * self.gate, v.1 * self.gate);
        }
    }

    fn even_out(&mut self, audio: &mut [f32; HOP]) {
        const RISE: f32 = 0.051_936_4; // 150 ms
        const FALL: f32 = 0.002_663_1; // 3 s
        let db = 10.0 * (audio.iter().map(|v| v * v).sum::<f32>() / HOP as f32 + 1e-12).log10();
        if db > (self.level - 25.0).max(-55.0) {
            self.level += if db > self.level { RISE } else { FALL } * (db - self.level);
        }
        let want = power_of_ten((LEVEL_DB - self.level).clamp(-12.0, 18.0));
        let step = (want - self.gain) * 0.08;
        for (i, v) in audio.iter_mut().enumerate() {
            *v *= self.gain + step * i as f32 / HOP as f32;
            if v.abs() > 0.5 {
                *v = v.signum() * (0.5 + 0.45 * ((v.abs() - 0.5) / 0.45).tanh());
            }
        }
        self.gain += step;
    }
}

struct Memory {
    deep: Vec<Vec<f32>>,
    above: [[f32; WIDE]; BLOCKS], // what the bands above 4 kHz last told the bands below
}

pub struct Stream {
    audio: [f32; HOP],
    recent: [f32; FFT],
    spectra: [Spectrum; LOOK],
    overlap: [f32; FFT],
    memory: Memory,
    finish: Finish,
    quiet_hops: usize,
    narrow_hops: usize,
    hops: usize,
}

impl Stream {
    fn new() -> Self {
        Stream {
            audio: [0.0; HOP],
            recent: [0.0; FFT],
            spectra: [[(0.0, 0.0); BINS]; LOOK],
            overlap: [0.0; FFT],
            memory: Memory { deep: vec![vec![0.0; BANDS * DEEP]; BLOCKS], above: [[0.0; WIDE]; BLOCKS] },
            finish: Finish::new(),
            quiet_hops: 0,
            narrow_hops: 0,
            hops: 0,
        }
    }

    fn hear(&mut self, model: &mut Model) {
        let energy = self.audio.iter().map(|v| v * v).sum::<f32>() / HOP as f32;
        self.quiet_hops = if energy < QUIET { self.quiet_hops + 1 } else { 0 };
        self.recent.copy_within(HOP.., 0);
        self.recent[FFT - HOP..].copy_from_slice(&self.audio);
        if self.quiet_hops >= QUIET_HOPS {
            self.spectra = [[(0.0, 0.0); BINS]; LOOK];
            self.finish.spectrum(&model.tilt, &mut [(0.0, 0.0); BINS], &[(0.0, 0.0); BINS]);
        } else {
            self.clean(model);
        }
        self.audio.copy_from_slice(&self.overlap[..HOP]);
        self.finish.even_out(&mut self.audio);
        self.overlap.copy_within(HOP.., 0);
        self.overlap[FFT - HOP..].fill(0.0);
    }

    fn clean(&mut self, model: &mut Model) {
        let mut v = [(0f32, 0f32); FFT];
        for i in 0..FFT {
            v[i].0 = self.recent[i] * model.window[i];
        }
        model.fourier(&mut v);
        let mut heard = [(0f32, 0f32); BINS];
        heard.copy_from_slice(&v[..BINS]);

        let power = |bins: &[(f32, f32)]| bins.iter().map(|(re, im)| re * re + im * im).sum::<f32>();
        let narrow = power(&heard[ABOVE_PHONE..]) <= NARROW * power(&heard[..PHONE_BINS]) + ROUNDING;
        self.narrow_hops = if narrow { self.narrow_hops + 1 } else { 0 };
        self.hops += 1;
        let bands = if self.narrow_hops > NARROW_HOPS && self.hops % REFRESH != 0 { PHONE_BANDS } else { BANDS };

        let mut clean = unsafe {
            model.encode(&heard, bands);
            model.think(&mut self.memory, bands);
            model.decode(&self.spectra[0], bands)
        };
        self.finish.spectrum(&model.tilt, &mut clean, &self.spectra[0]);
        self.spectra.rotate_left(1);
        self.spectra[LOOK - 1] = heard;

        for i in 0..FFT {
            v[i] = if i < BINS { (clean[i].0, -clean[i].1) } else { clean[FFT - i] };
        }
        model.fourier(&mut v);
        for i in 0..FFT {
            self.overlap[i] += v[i].0 * model.window[i] / (FFT as f32 * 1.5);
        }
    }
}

#[no_mangle]
pub extern "C" fn model_load() -> *mut Model {
    Box::into_raw(Box::new(Model::read(include_bytes!("../weights.bin"))))
}
#[no_mangle]
pub extern "C" fn stream_open() -> *mut Stream {
    Box::into_raw(Box::new(Stream::new()))
}
/// # Safety
/// `stream` comes from `stream_open` and is not used again.
#[no_mangle]
pub unsafe extern "C" fn stream_close(stream: *mut Stream) {
    drop(Box::from_raw(stream));
}
/// # Safety
/// `stream` comes from `stream_open`.
#[no_mangle]
pub unsafe extern "C" fn stream_audio(stream: *mut Stream) -> *mut f32 {
    (*stream).audio.as_mut_ptr()
}
/// Replaces the 128 samples in `stream_audio` with cleaned ones.
///
/// # Safety
/// `model` comes from `model_load` and `stream` from `stream_open`.
#[no_mangle]
pub unsafe extern "C" fn stream_hear(model: *mut Model, stream: *mut Stream) {
    (*stream).hear(&mut *model);
}
