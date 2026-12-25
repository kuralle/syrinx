#![no_std]

use core::arch::wasm32::*;
use core::cell::UnsafeCell;
use core::panic::PanicInfo;

#[panic_handler]
fn panic(_info: &PanicInfo) -> ! {
    unreachable()
}

const FRAME: usize = 512;
const CONTEXT: usize = 64;
const REFLECT: usize = 64;
const SIGNAL: usize = CONTEXT + FRAME;
const PADDED: usize = SIGNAL + REFLECT;
const FFT: usize = 256;
const HOP: usize = 128;
const BINS: usize = 129;
const BINS_PADDED: usize = 132;
const STEPS: usize = (PADDED - FFT) / HOP + 1;
const KERNEL: usize = 3;
const HIDDEN: usize = 128;
const GATES: usize = 4 * HIDDEN;

#[repr(C)]
struct Weights {
    stft: [[f32; FFT]; 2 * BINS],
    enc0_weight: [[f32; KERNEL * BINS_PADDED]; 128],
    enc0_bias: [f32; 128],
    enc1_weight: [[f32; KERNEL * 128]; 64],
    enc1_bias: [f32; 64],
    enc2_weight: [[f32; KERNEL * 64]; 64],
    enc2_bias: [f32; 64],
    enc3_weight: [[f32; KERNEL * 64]; 128],
    enc3_bias: [f32; 128],
    lstm_input_weight: [[f32; HIDDEN]; GATES],
    lstm_hidden_weight: [[f32; HIDDEN]; GATES],
    lstm_input_bias: [f32; GATES],
    lstm_hidden_bias: [f32; GATES],
    head_weight: [f32; HIDDEN],
    head_bias: f32,
}

#[repr(C, align(16))]
struct Aligned<T>(T);

static WEIGHT_BYTES: Aligned<[u8; core::mem::size_of::<Weights>()]> =
    Aligned(*include_bytes!("weights.bin"));

fn weights() -> &'static Weights {
    unsafe { &*(WEIGHT_BYTES.0.as_ptr() as *const Weights) }
}

#[repr(C, align(16))]
struct Kernel {
    input: [f32; FRAME],
    signal: [f32; PADDED],
    context: [f32; CONTEXT],
    hidden: [f32; HIDDEN],
    cell: [f32; HIDDEN],
    gates: [f32; GATES],
    spectrum: [f32; (STEPS + 2) * BINS_PADDED],
    enc0: [f32; (STEPS + 2) * 128],
    enc1: [f32; 4 * 64],
    enc2: [f32; 3 * 64],
    enc3: [f32; HIDDEN],
    pcm16: [i16; FRAME],
}

struct Global<T>(UnsafeCell<T>);

unsafe impl<T> Sync for Global<T> {}

static KERNEL_STATE: Global<Kernel> = Global(UnsafeCell::new(Kernel {
    input: [0.0; FRAME],
    signal: [0.0; PADDED],
    context: [0.0; CONTEXT],
    hidden: [0.0; HIDDEN],
    cell: [0.0; HIDDEN],
    gates: [0.0; GATES],
    spectrum: [0.0; (STEPS + 2) * BINS_PADDED],
    enc0: [0.0; (STEPS + 2) * 128],
    enc1: [0.0; 4 * 64],
    enc2: [0.0; 3 * 64],
    enc3: [0.0; HIDDEN],
    pcm16: [0; FRAME],
}));

#[inline(always)]
unsafe fn load(source: *const f32) -> v128 {
    v128_load(source as *const v128)
}

#[inline(always)]
unsafe fn store(target: *mut f32, value: v128) {
    v128_store(target as *mut v128, value)
}

#[inline(always)]
fn madd(a: v128, b: v128, c: v128) -> v128 {
    f32x4_add(f32x4_mul(a, b), c)
}

#[inline(always)]
fn dot(a: &[f32], b: &[f32]) -> f32 {
    debug_assert!(a.len() == b.len() && a.len() % 4 == 0);
    let length = a.len();
    let (a, b) = (a.as_ptr(), b.as_ptr());
    let mut sums = [f32x4_splat(0.0); 4];
    let mut i = 0;
    unsafe {
        while i + 16 <= length {
            sums[0] = madd(load(a.add(i)), load(b.add(i)), sums[0]);
            sums[1] = madd(load(a.add(i + 4)), load(b.add(i + 4)), sums[1]);
            sums[2] = madd(load(a.add(i + 8)), load(b.add(i + 8)), sums[2]);
            sums[3] = madd(load(a.add(i + 12)), load(b.add(i + 12)), sums[3]);
            i += 16;
        }
        while i + 4 <= length {
            sums[0] = madd(load(a.add(i)), load(b.add(i)), sums[0]);
            i += 4;
        }
    }
    let sum = f32x4_add(f32x4_add(sums[0], sums[1]), f32x4_add(sums[2], sums[3]));
    f32x4_extract_lane::<0>(sum)
        + f32x4_extract_lane::<1>(sum)
        + f32x4_extract_lane::<2>(sum)
        + f32x4_extract_lane::<3>(sum)
}

#[inline(always)]
fn polynomial(x: v128, coefficients: &[f32]) -> v128 {
    let mut result = f32x4_splat(coefficients[0]);
    for &coefficient in &coefficients[1..] {
        result = madd(result, x, f32x4_splat(coefficient));
    }
    result
}

#[inline(always)]
fn tanh(value: v128) -> v128 {
    let x = f32x4_max(f32x4_splat(-9.0), f32x4_min(f32x4_splat(9.0), value));
    let square = f32x4_mul(x, x);
    let numerator = polynomial(
        square,
        &[
            -2.76076847742355e-16,
            2.00018790482477e-13,
            -8.60467152213735e-11,
            5.12229709037114e-08,
            1.48572235717979e-05,
            6.37261928875436e-04,
            4.89352455891786e-03,
        ],
    );
    let denominator = polynomial(
        square,
        &[
            1.19825839466702e-06,
            1.18534705686654e-04,
            2.26843463243900e-03,
            4.89352518554385e-03,
        ],
    );
    f32x4_div(f32x4_mul(x, numerator), denominator)
}

#[inline(always)]
fn sigmoid(value: v128) -> v128 {
    let x = f32x4_max(f32x4_splat(-18.0), f32x4_min(f32x4_splat(18.0), value));
    let square = f32x4_mul(x, x);
    let numerator = polynomial(
        square,
        &[
            4.37031012579801e-11,
            1.15627324459942e-07,
            6.08574864600143e-05,
            8.51377133304701e-03,
            2.48287947061529e-01,
        ],
    );
    let denominator = polynomial(
        square,
        &[
            6.10247389755681e-13,
            5.76102136993427e-09,
            6.29106785017040e-06,
            1.70198817374094e-03,
            1.16817656904453e-01,
            9.93151921023180e-01,
        ],
    );
    let centred = f32x4_div(f32x4_mul(x, numerator), denominator);
    let probability = f32x4_add(centred, f32x4_splat(0.5));
    f32x4_max(f32x4_splat(0.0), f32x4_min(f32x4_splat(1.0), probability))
}

#[inline(always)]
fn conv_relu<const WINDOW: usize>(
    input: &[f32],
    stride: usize,
    weight: &[[f32; WINDOW]],
    bias: &[f32],
    output: &mut [f32],
) {
    let channels = WINDOW / KERNEL;
    for (step, frame) in output.chunks_exact_mut(weight.len()).enumerate() {
        let start = step * stride * channels;
        let window = &input[start..start + WINDOW];
        for ((out, row), offset) in frame.iter_mut().zip(weight).zip(bias) {
            let value = dot(row, window) + offset;
            *out = if value > 0.0 { value } else { 0.0 };
        }
    }
}

impl Kernel {
    fn reset(&mut self) {
        self.context = [0.0; CONTEXT];
        self.hidden = [0.0; HIDDEN];
        self.cell = [0.0; HIDDEN];
    }

    fn process(&mut self) -> f32 {
        let weights = weights();
        self.signal[..CONTEXT].copy_from_slice(&self.context);
        self.signal[CONTEXT..SIGNAL].copy_from_slice(&self.input);
        for i in 0..REFLECT {
            self.signal[SIGNAL + i] = self.signal[SIGNAL - 2 - i];
        }
        self.context.copy_from_slice(&self.input[FRAME - CONTEXT..]);

        for step in 0..STEPS {
            let window = &self.signal[step * HOP..step * HOP + FFT];
            for bin in 0..BINS {
                let re = dot(&weights.stft[bin], window);
                let im = dot(&weights.stft[BINS + bin], window);
                self.spectrum[(step + 1) * BINS_PADDED + bin] = f32x4_extract_lane::<0>(
                    f32x4_sqrt(f32x4_splat(re * re + im * im)),
                );
            }
        }

        conv_relu(
            &self.spectrum,
            1,
            &weights.enc0_weight,
            &weights.enc0_bias,
            &mut self.enc0[128..(STEPS + 1) * 128],
        );
        conv_relu(
            &self.enc0,
            2,
            &weights.enc1_weight,
            &weights.enc1_bias,
            &mut self.enc1[64..3 * 64],
        );
        conv_relu(
            &self.enc1,
            2,
            &weights.enc2_weight,
            &weights.enc2_bias,
            &mut self.enc2[64..2 * 64],
        );
        conv_relu(
            &self.enc2,
            1,
            &weights.enc3_weight,
            &weights.enc3_bias,
            &mut self.enc3,
        );

        self.step_lstm(weights);
        self.head(weights)
    }

    fn step_lstm(&mut self, weights: &Weights) {
        for i in 0..GATES {
            self.gates[i] = dot(&weights.lstm_input_weight[i], &self.enc3)
                + dot(&weights.lstm_hidden_weight[i], &self.hidden)
                + (weights.lstm_input_bias[i] + weights.lstm_hidden_bias[i]);
        }
        let gates = self.gates.as_ptr();
        let cell = self.cell.as_mut_ptr();
        let hidden = self.hidden.as_mut_ptr();
        for i in (0..HIDDEN).step_by(4) {
            unsafe {
                let input = sigmoid(load(gates.add(i)));
                let forget = sigmoid(load(gates.add(HIDDEN + i)));
                let candidate = tanh(load(gates.add(2 * HIDDEN + i)));
                let output = sigmoid(load(gates.add(3 * HIDDEN + i)));
                let next = madd(forget, load(cell.add(i)), f32x4_mul(input, candidate));
                store(cell.add(i), next);
                store(hidden.add(i), f32x4_mul(output, tanh(next)));
            }
        }
    }

    fn head(&self, weights: &Weights) -> f32 {
        let mut active = self.hidden;
        for value in &mut active {
            *value = if *value > 0.0 { *value } else { 0.0 };
        }
        let logit = dot(&weights.head_weight, &active) + weights.head_bias;
        f32x4_extract_lane::<0>(sigmoid(f32x4_splat(logit)))
    }
}

fn kernel() -> &'static mut Kernel {
    unsafe { &mut *KERNEL_STATE.0.get() }
}

#[no_mangle]
pub extern "C" fn vad_input_f32_ptr() -> *mut f32 {
    kernel().input.as_mut_ptr()
}

#[no_mangle]
pub extern "C" fn vad_input_pcm16_ptr() -> *mut i16 {
    kernel().pcm16.as_mut_ptr()
}

#[no_mangle]
pub extern "C" fn vad_reset() {
    kernel().reset();
}

#[no_mangle]
pub extern "C" fn vad_process_f32() -> f32 {
    kernel().process()
}

#[no_mangle]
pub extern "C" fn vad_process_pcm16() -> f32 {
    let kernel = kernel();
    for (sample, pcm) in kernel.input.iter_mut().zip(&kernel.pcm16) {
        *sample = *pcm as f32 / 32768.0;
    }
    kernel.process()
}
