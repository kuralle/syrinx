//! turn-1-mini (p99lab, Apache-2.0): one 160 ms streaming step in WebAssembly.
//! Every matrix is laid out as [feature][8 frames], so one kernel does all the multiplying.
use core::arch::wasm32::*;
use std::f64::consts::PI;

const B: usize = 8;
const D: usize = 256;
const HEADS: usize = 4;
const DH: usize = 64;
const LAYERS: usize = 6;
const PAST: usize = 60;
const KEYS: usize = PAST + B;
const STEP: usize = 2560;
const HIST: usize = 304;
const MEL: usize = 80;
const FFT: usize = 400;
const BINS: usize = 201;
const TAPS: usize = 41;

/// Rows of the weight matrix interleaved four at a time.
struct Linear { rows: usize, cols: usize, w: Vec<f32>, b: Vec<f32> }

impl Linear {
    fn new(rows: usize, cols: usize, b: Vec<f32>, at: impl Fn(usize, usize) -> f32) -> Self {
        let mut l = Linear { rows, cols, w: vec![0.0; rows.next_multiple_of(4) * cols], b };
        l.fill(at);
        l
    }
    fn fill(&mut self, at: impl Fn(usize, usize) -> f32) {
        for r in 0..self.rows {
            let panel = (r / 4) * 4 * self.cols;
            for c in 0..self.cols { self.w[panel + c * 4 + r % 4] = at(r, c); }
        }
    }
    fn run(&self, x: &[f32], y: &mut [f32]) {
        assert!(x.len() >= self.cols * B && y.len() >= self.rows.next_multiple_of(4) * B);
        for p in 0..self.rows.div_ceil(4) {
            unsafe {
                let w = self.w.as_ptr().add(p * 4 * self.cols);
                let mut a = [f32x4_splat(0.0); 8];
                for c in 0..self.cols {
                    let x0 = v128_load(x.as_ptr().add(c * B) as *const v128);
                    let x1 = v128_load(x.as_ptr().add(c * B + 4) as *const v128);
                    for r in 0..4 {
                        let k = v128_load32_splat(w.add(c * 4 + r) as *const u32);
                        a[2 * r] = f32x4_relaxed_madd(k, x0, a[2 * r]);
                        a[2 * r + 1] = f32x4_relaxed_madd(k, x1, a[2 * r + 1]);
                    }
                }
                for r in 0..4 {
                    let bias = f32x4_splat(self.b.get(p * 4 + r).copied().unwrap_or(0.0));
                    let out = y.as_mut_ptr().add((p * 4 + r) * B);
                    v128_store(out as *mut v128, f32x4_add(a[2 * r], bias));
                    v128_store(out.add(4) as *mut v128, f32x4_add(a[2 * r + 1], bias));
                }
            }
        }
    }
}

fn exp(x: v128) -> v128 {
    let x = f32x4_max(f32x4_min(x, f32x4_splat(88.0)), f32x4_splat(-87.0));
    let n = f32x4_nearest(f32x4_mul(x, f32x4_splat(1.442_695)));
    let r = f32x4_relaxed_madd(n, f32x4_splat(-0.693_359_4), x);
    let r = f32x4_relaxed_madd(n, f32x4_splat(2.121_944_4e-4), r);
    let mut p = f32x4_splat(1.0 / 720.0);
    for c in [1.0 / 120.0, 1.0 / 24.0, 1.0 / 6.0, 0.5, 1.0, 1.0] { p = f32x4_relaxed_madd(p, r, f32x4_splat(c)); }
    f32x4_mul(p, i32x4_shl(i32x4_add(i32x4_trunc_sat_f32x4(n), i32x4_splat(127)), 23))
}

fn each(x: &mut [f32], f: impl Fn(v128) -> v128) {
    for c in x.chunks_exact_mut(4) {
        unsafe { v128_store(c.as_mut_ptr() as *mut v128, f(v128_load(c.as_ptr() as *const v128))) }
    }
}

fn gelu(x: &mut [f32]) {
    each(x, |v| {
        let z = f32x4_mul(f32x4_abs(v), f32x4_splat(core::f32::consts::FRAC_1_SQRT_2));
        let t = f32x4_div(f32x4_splat(1.0), f32x4_relaxed_madd(z, f32x4_splat(0.327_591_1), f32x4_splat(1.0)));
        let mut p = f32x4_splat(1.061_405_4);
        for c in [-1.453_152, 1.421_413_7, -0.284_496_74, 0.254_829_6] { p = f32x4_relaxed_madd(p, t, f32x4_splat(c)); }
        let tail = f32x4_mul(f32x4_mul(p, t), exp(f32x4_neg(f32x4_mul(z, z))));
        let half = f32x4_mul(f32x4_mul(f32x4_abs(v), tail), f32x4_splat(0.5));
        f32x4_sub(f32x4_max(v, f32x4_splat(0.0)), half)
    });
}

struct Norm { w: Vec<f32>, b: Vec<f32> }

impl Norm {
    fn run(&self, x: &[f32], y: &mut [f32]) {
        let n = self.w.len();
        for j in 0..B / 4 {
            unsafe {
                let at = |i: usize| v128_load(x.as_ptr().add(i * B + j * 4) as *const v128);
                let mut sum = f32x4_splat(0.0);
                for i in 0..n { sum = f32x4_add(sum, at(i)); }
                let mean = f32x4_div(sum, f32x4_splat(n as f32));
                let mut var = f32x4_splat(0.0);
                for i in 0..n { let d = f32x4_sub(at(i), mean); var = f32x4_relaxed_madd(d, d, var); }
                let scale = f32x4_div(f32x4_splat(1.0), f32x4_sqrt(f32x4_add(f32x4_div(var, f32x4_splat(n as f32)), f32x4_splat(1e-5))));
                for i in 0..n {
                    let v = f32x4_mul(f32x4_sub(at(i), mean), scale);
                    v128_store(y.as_mut_ptr().add(i * B + j * 4) as *mut v128, f32x4_relaxed_madd(v, f32x4_splat(self.w[i]), f32x4_splat(self.b[i])));
                }
            }
        }
    }
}

struct Reader<'a> { bytes: &'a [u8], int8: bool }

impl Reader<'_> {
    fn floats(&mut self, n: usize) -> Vec<f32> {
        let (head, rest) = self.bytes.split_at(n * 4);
        self.bytes = rest;
        head.chunks_exact(4).map(|c| f32::from_le_bytes(c.try_into().unwrap())).collect()
    }
    fn norm(&mut self, n: usize) -> Norm { Norm { w: self.floats(n), b: self.floats(n) } }
    fn linear(&mut self, rows: usize, cols: usize) -> Linear {
        if !self.int8 {
            let w = self.floats(rows * cols);
            return Linear::new(rows, cols, self.floats(rows), |r, c| w[r * cols + c]);
        }
        let scale = self.floats(rows);
        let (q, rest) = self.bytes.split_at(rows * cols);
        self.bytes = rest;
        Linear::new(rows, cols, self.floats(rows), |r, c| q[r * cols + c] as i8 as f32 * scale[r])
    }
}

struct Block { n1: Norm, qkv: Linear, out: Linear, n2: Norm, up: Linear, down: Linear }

pub struct Model {
    lowpass: [f32; TAPS], window: Vec<f32>, cos: Linear, sin: Linear, bank: Linear,
    conv1: Linear, conv2: Linear, blocks: Vec<Block>, norm: Norm, head_norm: Norm, head1: Linear, head2: Linear,
    bias: Vec<f32>, keys: Linear, values: Linear,
}

fn lowpass() -> [f32; TAPS] {
    let bessel = |x: f64| { let (mut s, mut t) = (1.0, 1.0); for k in 1..40 { t *= (x / 2.0 / k as f64).powi(2); s += t; } s };
    let mut h = [0f64; TAPS];
    for (i, v) in h.iter_mut().enumerate() {
        let m = i as f64 - 20.0;
        let sinc = if m == 0.0 { 0.5 } else { (PI * m / 2.0).sin() / (PI * m) };
        *v = sinc * bessel(5.0 * (1.0 - (m / 20.0).powi(2)).sqrt()) / bessel(5.0);
    }
    let sum: f64 = h.iter().sum();
    h.map(|v| (v / sum) as f32)
}

fn mel_bank() -> Linear {
    let mel = |f: f64| 2595.0 * (1.0 + f / 700.0).log10();
    let edge: Vec<usize> = (0..MEL + 2).map(|i| {
        let m = mel(20.0) + (mel(8000.0) - mel(20.0)) * i as f64 / (MEL + 1) as f64;
        (401.0 * 700.0 * (10f64.powf(m / 2595.0) - 1.0) / 16000.0 + 1e-6).floor() as usize
    }).collect();
    Linear::new(MEL, BINS, vec![], |m, k| {
        let (l, c, r) = (edge[m], edge[m + 1], edge[m + 2]);
        if k >= l && k < c { (k - l) as f32 / (c - l) as f32 } else if k >= c && k < r { (r - k) as f32 / (r - c) as f32 } else { 0.0 }
    })
}

impl Model {
    fn load(bytes: &[u8]) -> Self {
        let mut r = Reader { bytes: &bytes[4..], int8: bytes[0] == 1 };
        let (conv1, conv2) = (r.linear(D, MEL * 3), r.linear(D, D * 3));
        let blocks = (0..LAYERS).map(|_| Block { n1: r.norm(D), qkv: r.linear(3 * D, D), out: r.linear(D, D), n2: r.norm(D), up: r.linear(4 * D, D), down: r.linear(D, 4 * D) }).collect();
        let (norm, head_norm, head1, head2) = (r.norm(D), r.norm(4 * D), r.linear(D, 4 * D), r.linear(1, D));
        assert!(r.bytes.is_empty());
        let mut bias = vec![-1e30; HEADS * KEYS * B];
        for h in 0..HEADS { for j in 0..KEYS { for i in 0..B {
            let ahead = (PAST + i) as i32 - j as i32;
            if (0..PAST as i32).contains(&ahead) { bias[(h * KEYS + j) * B + i] = -ahead as f32 * 0.25f32.powi(h as i32 + 1); }
        } } }
        let angle = |k: usize, n: usize| 2.0 * PI * ((k * n) % FFT) as f64 / FFT as f64;
        Model {
            lowpass: lowpass(),
            window: (0..FFT).map(|n| (0.5 - 0.5 * (2.0 * PI * n as f64 / FFT as f64).cos()) as f32).collect(),
            cos: Linear::new(BINS, BINS, vec![], |k, n| angle(k, n).cos() as f32),
            sin: Linear::new(BINS, BINS, vec![], |k, n| angle(k, n).sin() as f32),
            bank: mel_bank(),
            conv1, conv2, blocks, norm, head_norm, head1, head2, bias,
            keys: Linear::new(KEYS, DH, vec![], |_, _| 0.0), values: Linear::new(DH, KEYS, vec![], |_, _| 0.0),
        }
    }
}

pub struct Stream {
    audio: [f32; STEP], probs: [f32; B],
    past: [f32; HIST], mel: [f32; MEL * 2], sub: [f32; D * 2],
    k: Vec<f32>, v: Vec<f32>, h6: Vec<f32>, seen: usize,
}

impl Stream {
    fn new() -> Self {
        Stream { audio: [0.0; STEP], probs: [0.0; B], past: [0.0; HIST], mel: [0.0; MEL * 2], sub: [0.0; D * 2],
            k: vec![0.0; LAYERS * HEADS * PAST * DH], v: vec![0.0; LAYERS * HEADS * PAST * DH], h6: vec![0.0; PAST * D], seen: 0 }
    }
}

fn band_limit(h: &[f32; TAPS], x: &[f32], y: &mut [f32]) {
    let half: Vec<f32> = (0..x.len() / 2).map(|n| (0..TAPS).filter(|k| k % 2 == 1 || *k == 20).map(|k| {
        let i = 2 * n + 20; if i >= k && i - k < x.len() { h[k] * x[i - k] } else { 0.0 }
    }).sum()).collect();
    for (m, out) in y.iter_mut().enumerate() {
        *out = (m % 2..TAPS).step_by(2).map(|k| {
            let i = m + 20; if i >= k && (i - k) / 2 < half.len() { 2.0 * h[k] * half[(i - k) / 2] } else { 0.0 }
        }).sum();
    }
}

fn log_mel(m: &Model, wav: &[f32], mel: &mut [f32]) {
    let (mut even, mut odd) = (vec![0.0; BINS * B], vec![0.0; BINS * B]);
    let (mut re, mut im, mut out) = (vec![0.0; 204 * B], vec![0.0; 204 * B], vec![0.0; MEL * B]);
    for half in 0..2 {
        for f in 0..B {
            let x = &wav[(half * B + f) * 160..][..FFT];
            let w = |n: usize| x[n] * m.window[n];
            even[f] = w(0);
            even[200 * B + f] = w(200);
            for n in 1..200 { even[n * B + f] = w(n) + w(FFT - n); odd[n * B + f] = w(n) - w(FFT - n); }
        }
        m.cos.run(&even, &mut re);
        m.sin.run(&odd, &mut im);
        for (a, b) in re.iter_mut().zip(&im) { *a = *a * *a + b * b; }
        m.bank.run(&re, &mut out);
        for c in 0..MEL { for f in 0..B { mel[c * 18 + 2 + half * B + f] = (out[c * B + f].max(1e-10).ln() + 10.0) / 5.0; } }
    }
}

fn step(m: &mut Model, s: &mut Stream, commit: bool) {
    let mut win = vec![0.0; HIST + STEP];
    win[..HIST].copy_from_slice(&s.past);
    win[HIST..].copy_from_slice(&s.audio);
    let mut wav = vec![0.0; HIST + STEP];
    band_limit(&m.lowpass, &win, &mut wav);

    let mut mel = vec![0.0; MEL * 18];
    for c in 0..MEL { mel[c * 18..][..2].copy_from_slice(&s.mel[c * 2..][..2]); }
    log_mel(m, &wav[64..], &mut mel);

    let mut sub = vec![0.0; D * 18];
    for c in 0..D { sub[c * 18..][..2].copy_from_slice(&s.sub[c * 2..][..2]); }
    let (mut unfolded, mut y) = (vec![0.0; D * 3 * B], vec![0.0; 4 * D * B]);
    for half in 0..2 {
        for c in 0..MEL { for k in 0..3 { unfolded[(c * 3 + k) * B..][..B].copy_from_slice(&mel[c * 18 + half * B + k..][..B]); } }
        m.conv1.run(&unfolded, &mut y);
        gelu(&mut y[..D * B]);
        for c in 0..D { sub[c * 18 + 2 + half * B..][..B].copy_from_slice(&y[c * B..][..B]); }
    }
    for c in 0..D { for k in 0..3 { for t in 0..B { unfolded[(c * 3 + k) * B + t] = sub[c * 18 + 2 * t + k]; } } }
    let mut x = vec![0.0; D * B];
    m.conv2.run(&unfolded, &mut x);
    gelu(&mut x);

    let (mut n, mut qkv, mut o, mut att) = (vec![0.0; D * B], vec![0.0; 3 * D * B], vec![0.0; D * B], vec![0.0; KEYS * B]);
    let mut taps = vec![0.0; 4 * D * B];
    let first = PAST - s.seen;
    for l in 0..LAYERS {
        let b = &m.blocks[l];
        b.n1.run(&x, &mut n);
        b.qkv.run(&n, &mut qkv);
        for h in 0..HEADS {
            let at = (l * HEADS + h) * PAST * DH;
            let (kc, vc) = (&mut s.k[at..at + PAST * DH], &mut s.v[at..at + PAST * DH]);
            let (q, k, v) = (&qkv[h * DH * B..], &qkv[(D + h * DH) * B..], &qkv[(2 * D + h * DH) * B..]);
            m.keys.fill(|j, d| 0.125 * if j < PAST { kc[j * DH + d] } else { k[d * B + j - PAST] });
            m.values.fill(|d, j| if j < PAST { vc[j * DH + d] } else { v[d * B + j - PAST] });
            m.keys.run(q, &mut att);
            soften(&mut att, &m.bias[h * KEYS * B..][..KEYS * B], first);
            m.values.run(&att, &mut o[h * DH * B..][..DH * B]);
            if commit {
                for (c, new) in [(kc, k), (vc, v)] {
                    c.copy_within(B * DH.., 0);
                    for t in 0..B { for d in 0..DH { c[(PAST - B + t) * DH + d] = new[d * B + t]; } }
                }
            }
        }
        b.out.run(&o, &mut n);
        add(&mut x, &n);
        b.n2.run(&x, &mut n);
        b.up.run(&n, &mut y);
        gelu(&mut y);
        b.down.run(&y, &mut n);
        add(&mut x, &n);
        if l == LAYERS - 1 { m.norm.run(&x, &mut n); x.copy_from_slice(&n); }
        if l % 2 == 1 { taps[l / 2 * D * B..][..D * B].copy_from_slice(&x); }
    }

    for d in 0..D {
        let at = |j: usize| if j < PAST { s.h6[j * D + d] } else { x[d * B + j - PAST] };
        let mut sum: f32 = (1..51).map(at).sum();
        for i in 0..B { taps[(3 * D + d) * B + i] = sum / 50.0; sum += at(51 + i) - at(1 + i); }
    }
    let mut normed = vec![0.0; 4 * D * B];
    m.head_norm.run(&taps, &mut normed);
    m.head1.run(&normed, &mut o);
    gelu(&mut o);
    let mut logit = [0.0; 4 * B];
    m.head2.run(&o, &mut logit);
    for i in 0..B { s.probs[i] = 1.0 / (1.0 + (-logit[i]).exp()); }

    if !commit { return; }
    s.past.copy_from_slice(&win[STEP..]);
    for c in 0..MEL { s.mel[c * 2..][..2].copy_from_slice(&mel[c * 18 + 16..][..2]); }
    for c in 0..D { s.sub[c * 2..][..2].copy_from_slice(&sub[c * 18 + 16..][..2]); }
    s.h6.copy_within(B * D.., 0);
    for t in 0..B { for d in 0..D { s.h6[(PAST - B + t) * D + d] = x[d * B + t]; } }
    s.seen = (s.seen + B).min(PAST);
}

fn add(x: &mut [f32], y: &[f32]) { for (a, b) in x.iter_mut().zip(y) { *a += b; } }

fn soften(att: &mut [f32], bias: &[f32], first: usize) {
    att[..first * B].fill(-1e30);
    let mut top = [f32::NEG_INFINITY; B];
    for (row, bias) in att.chunks_exact_mut(B).zip(bias.chunks_exact(B)).skip(first) { for i in 0..B { row[i] += bias[i]; top[i] = top[i].max(row[i]); } }
    let mut sum = [0.0; B];
    for row in att.chunks_exact_mut(B) {
        let masked: [bool; B] = core::array::from_fn(|i| row[i] < -1e29);
        for i in 0..B { row[i] -= top[i]; }
        each(row, exp);
        for i in 0..B { if masked[i] { row[i] = 0.0 } sum[i] += row[i]; }
    }
    for row in att.chunks_exact_mut(B) { for i in 0..B { row[i] /= sum[i]; } }
}

static WEIGHTS: &[u8] = include_bytes!("../weights.bin");

#[no_mangle] pub extern "C" fn model_load() -> *mut Model { Box::into_raw(Box::new(Model::load(WEIGHTS))) }
#[no_mangle] pub extern "C" fn stream_open() -> *mut Stream { Box::into_raw(Box::new(Stream::new())) }
/// # Safety
/// `s` comes from `stream_open` and is not used again.
#[no_mangle] pub unsafe extern "C" fn stream_close(s: *mut Stream) { drop(Box::from_raw(s)) }
/// # Safety
/// `s` comes from `stream_open`.
#[no_mangle] pub unsafe extern "C" fn stream_audio(s: *mut Stream) -> *mut f32 { (*s).audio.as_mut_ptr() }
/// # Safety
/// `s` comes from `stream_open`.
#[no_mangle] pub unsafe extern "C" fn stream_probs(s: *mut Stream) -> *mut f32 { (*s).probs.as_mut_ptr() }
/// # Safety
/// `m` comes from `model_load` and `s` from `stream_open`.
#[no_mangle] pub unsafe extern "C" fn stream_step(m: *mut Model, s: *mut Stream, commit: bool) { step(&mut *m, &mut *s, commit) }
