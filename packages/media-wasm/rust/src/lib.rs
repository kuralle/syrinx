#![no_std]

use core::arch::wasm32::*;
use core::cell::UnsafeCell;
use core::panic::PanicInfo;
use core::ptr;

#[panic_handler]
fn panic(_info: &PanicInfo) -> ! {
    unreachable()
}

const IN_BYTES: usize = 32_768;
const OUT_HEADER: usize = 16;
const OUT_BYTES: usize = 32_768;
const MAX_IN_SAMPLES: usize = 8_192;
const MAX_OUT_SAMPLES: usize = OUT_BYTES / 4;
const MAX_TAPS: usize = 192;
const WORK_LEN: usize = MAX_TAPS + MAX_IN_SAMPLES + 16;
const MAX_STREAMS: usize = 64;
const MAX_BANKS: usize = 16;
const COEF_CAPACITY: usize = 32_768;
const MAX_PHASES: usize = 64;

const DECIM_TAPS: usize = 48;
const DECIM_BETA: f64 = 5.8;
const DECIM_CUTOFF: f64 = 0.506;
const HALF_TAPS: usize = 16;
const BETA: f64 = 5.65;
const PI: f64 = core::f64::consts::PI;

const FREE: u32 = 0;
const COPY: u32 = 1;
const DECIM: u32 = 2;
const HALF: u32 = 3;
const POLY: u32 = 4;

const ERR: i32 = -1;
const ERR_FULL: i32 = -1;
const ERR_RATE: i32 = -2;
const ERR_ARENA: i32 = -3;

#[repr(C, align(16))]
struct Aligned<T>(T);

struct Global<T>(UnsafeCell<T>);

unsafe impl<T> Sync for Global<T> {}

impl<T> Global<T> {
    const fn new(value: T) -> Self {
        Self(UnsafeCell::new(value))
    }

    fn ptr(&self) -> *mut T {
        self.0.get()
    }
}

#[derive(Copy, Clone)]
struct Stream {
    kind: u32,
    l: u32,
    m: u32,
    taps: u32,
    phases: u32,
    bank: u32,
    coefs: u32,
    acc: u64,
    history: [f32; MAX_TAPS],
}

impl Stream {
    const EMPTY: Stream = Stream {
        kind: FREE,
        l: 0,
        m: 0,
        taps: 0,
        phases: 0,
        bank: 0,
        coefs: 0,
        acc: 0,
        history: [0.0; MAX_TAPS],
    };
}

#[derive(Copy, Clone)]
struct Bank {
    l: u32,
    m: u32,
    refs: u32,
    offset: u32,
    len: u32,
}

impl Bank {
    const EMPTY: Bank = Bank {
        l: 0,
        m: 0,
        refs: 0,
        offset: 0,
        len: 0,
    };
}

struct Plan {
    kind: u32,
    taps: usize,
    phases: usize,
    rows: usize,
    cutoff: f64,
}

static IN_BUF: Global<Aligned<[u8; IN_BYTES]>> = Global::new(Aligned([0; IN_BYTES]));
static OUT_BUF: Global<Aligned<[u8; OUT_HEADER + OUT_BYTES]>> =
    Global::new(Aligned([0; OUT_HEADER + OUT_BYTES]));
static WORK: Global<Aligned<[f32; WORK_LEN]>> = Global::new(Aligned([0.0; WORK_LEN]));
static COEFS: Global<Aligned<[f32; COEF_CAPACITY]>> = Global::new(Aligned([0.0; COEF_CAPACITY]));
static MULAW_DECODE: Global<[i16; 256]> = Global::new([0; 256]);
static ALAW_DECODE: Global<[i16; 256]> = Global::new([0; 256]);
static TABLES_READY: Global<bool> = Global::new(false);
static STREAMS: Global<[Stream; MAX_STREAMS]> = Global::new([Stream::EMPTY; MAX_STREAMS]);
static BANKS: Global<[Bank; MAX_BANKS]> = Global::new([Bank::EMPTY; MAX_BANKS]);

fn in_ptr() -> *mut u8 {
    IN_BUF.ptr() as *mut u8
}

fn out_payload() -> *mut u8 {
    unsafe { (OUT_BUF.ptr() as *mut u8).add(OUT_HEADER) }
}

fn work_ptr() -> *mut f32 {
    WORK.ptr() as *mut f32
}

fn coef_ptr() -> *mut f32 {
    COEFS.ptr() as *mut f32
}

fn nearest(x: f64) -> f64 {
    f64x2_extract_lane::<0>(f64x2_nearest(f64x2_splat(x)))
}

fn square_root(x: f64) -> f64 {
    f64x2_extract_lane::<0>(f64x2_sqrt(f64x2_splat(x)))
}

fn sine(x: f64) -> f64 {
    let r = x - nearest(x / (2.0 * PI)) * (2.0 * PI);
    let r2 = r * r;
    let mut term = r;
    let mut sum = r;
    let mut n = 1u32;
    while n <= 14 {
        term *= -r2 / ((2 * n) * (2 * n + 1)) as f64;
        sum += term;
        n += 1;
    }
    sum
}

fn bessel_i0(x: f64) -> f64 {
    let half_sq = 0.25 * x * x;
    let mut term = 1.0;
    let mut sum = 1.0;
    let mut k = 1u32;
    while k <= 32 {
        term *= half_sq / (k as f64 * k as f64);
        sum += term;
        if term < 1e-16 * sum {
            break;
        }
        k += 1;
    }
    sum
}

fn ideal_lowpass(x: f64, cutoff: f64) -> f64 {
    if x > -1e-9 && x < 1e-9 {
        2.0 * cutoff
    } else {
        sine(2.0 * PI * cutoff * x) / (PI * x)
    }
}

fn kaiser(u: f64, beta: f64) -> f64 {
    let rad = 1.0 - u * u;
    bessel_i0(beta * square_root(if rad > 0.0 { rad } else { 0.0 })) / bessel_i0(beta)
}

unsafe fn design_row(dst: *mut f32, taps: usize, center: f64, half_width: f64, cutoff: f64, beta: f64) {
    let mut row = [0.0f64; MAX_TAPS];
    let mut sum = 0.0;
    for k in 0..taps {
        let x = k as f64 - center;
        let h = ideal_lowpass(x, cutoff) * kaiser(x / half_width, beta);
        row[k] = h;
        sum += h;
    }
    for k in 0..taps {
        *dst.add(k) = (row[k] / sum) as f32;
    }
}

unsafe fn design_bank(dst: *mut f32, plan: &Plan) {
    match plan.kind {
        DECIM => design_row(dst, DECIM_TAPS, 23.5, 23.5, plan.cutoff, DECIM_BETA),
        HALF => design_row(dst, HALF_TAPS, 7.5, 7.5, plan.cutoff, BETA),
        _ => {
            let taps = plan.taps;
            for p in 0..plan.rows {
                let phi = p as f64 / plan.phases as f64;
                let center = (taps / 2 - 1) as f64 + phi;
                design_row(dst.add(p * taps), taps, center, (taps / 2) as f64, plan.cutoff, BETA);
            }
        }
    }
}

fn gcd(a: u32, b: u32) -> u32 {
    let mut x = a;
    let mut y = b;
    while y != 0 {
        let t = x % y;
        x = y;
        y = t;
    }
    x
}

fn plan_for(l: u32, m: u32) -> Option<Plan> {
    if l == 1 && m == 1 {
        return Some(Plan { kind: COPY, taps: 1, phases: 1, rows: 0, cutoff: 0.5 });
    }
    if l == 1 && (m == 2 || m == 3) {
        return Some(Plan {
            kind: DECIM,
            taps: DECIM_TAPS,
            phases: 1,
            rows: 1,
            cutoff: DECIM_CUTOFF / m as f64,
        });
    }
    if l == 2 && m == 1 {
        return Some(Plan { kind: HALF, taps: HALF_TAPS, phases: 2, rows: 1, cutoff: 0.5 });
    }
    let span = if m > l {
        (16 * m as u64 + l as u64 - 1) / l as u64
    } else {
        16
    };
    let taps = (span + 3) / 4 * 4;
    if taps > MAX_TAPS as u64 {
        return None;
    }
    let phases = if (l as usize) < MAX_PHASES { l as usize } else { MAX_PHASES };
    let cutoff = if m > l { 0.43 * l as f64 / m as f64 } else { 0.45 };
    Some(Plan {
        kind: POLY,
        taps: taps as usize,
        phases,
        rows: phases + 1,
        cutoff,
    })
}

fn free_offset(banks: &[Bank; MAX_BANKS], len: u32) -> Option<u32> {
    let mut offset = 0u32;
    'search: loop {
        for bank in banks.iter() {
            if bank.len != 0 && offset < bank.offset + bank.len && bank.offset < offset + len {
                offset = bank.offset + bank.len;
                continue 'search;
            }
        }
        return if offset as usize + len as usize <= COEF_CAPACITY {
            Some(offset)
        } else {
            None
        };
    }
}

fn free_slot(banks: &[Bank; MAX_BANKS]) -> Option<usize> {
    banks.iter().position(|bank| bank.len == 0)
}

unsafe fn acquire_bank(l: u32, m: u32, plan: &Plan) -> Option<(usize, u32)> {
    let banks = &mut *BANKS.ptr();
    for (index, bank) in banks.iter_mut().enumerate() {
        if bank.len != 0 && bank.l == l && bank.m == m {
            bank.refs += 1;
            return Some((index, bank.offset));
        }
    }
    let len = (plan.rows * plan.taps) as u32;
    let mut placed = free_slot(banks).zip(free_offset(banks, len));
    if placed.is_none() {
        for bank in banks.iter_mut() {
            if bank.refs == 0 {
                *bank = Bank::EMPTY;
            }
        }
        placed = free_slot(banks).zip(free_offset(banks, len));
    }
    let (slot, offset) = placed?;
    design_bank(coef_ptr().add(offset as usize), plan);
    banks[slot] = Bank { l, m, refs: 1, offset, len };
    Some((slot, offset))
}

unsafe fn ensure_tables() {
    if *TABLES_READY.ptr() {
        return;
    }
    let mulaw = &mut *MULAW_DECODE.ptr();
    let alaw = &mut *ALAW_DECODE.ptr();
    for i in 0..256usize {
        let u = !(i as i32) & 0xff;
        let exponent = (u >> 4) & 0x07;
        let magnitude = ((((u & 0x0f) << 3) + 0x84) << exponent) - 0x84;
        mulaw[i] = if u & 0x80 != 0 { -magnitude as i16 } else { magnitude as i16 };

        let a = i as i32 ^ 0x55;
        let segment = (a >> 4) & 0x07;
        let mantissa = a & 0x0f;
        let linear = if segment == 0 {
            (mantissa << 4) + 8
        } else {
            ((mantissa << 4) + 0x108) << (segment - 1)
        };
        alaw[i] = if a & 0x80 != 0 { linear as i16 } else { -linear as i16 };
    }
    *TABLES_READY.ptr() = true;
}

#[inline(always)]
unsafe fn load4(p: *const f32) -> v128 {
    v128_load(p as *const v128)
}

#[inline(always)]
fn reverse(v: v128) -> v128 {
    i32x4_shuffle::<3, 2, 1, 0>(v, v)
}

#[inline(always)]
fn horizontal_sum(v: v128) -> f32 {
    let pair = f32x4_add(v, i32x4_shuffle::<2, 3, 0, 1>(v, v));
    f32x4_extract_lane::<0>(f32x4_add(pair, i32x4_shuffle::<1, 0, 3, 2>(pair, pair)))
}

#[inline(always)]
unsafe fn dot_folded48(x: *const f32, h: *const f32) -> f32 {
    let a0 = f32x4_add(load4(x), reverse(load4(x.add(44))));
    let a1 = f32x4_add(load4(x.add(4)), reverse(load4(x.add(40))));
    let a2 = f32x4_add(load4(x.add(8)), reverse(load4(x.add(36))));
    let a3 = f32x4_add(load4(x.add(12)), reverse(load4(x.add(32))));
    let a4 = f32x4_add(load4(x.add(16)), reverse(load4(x.add(28))));
    let a5 = f32x4_add(load4(x.add(20)), reverse(load4(x.add(24))));
    let outer = f32x4_add(f32x4_mul(a0, load4(h)), f32x4_mul(a1, load4(h.add(4))));
    let middle = f32x4_add(f32x4_mul(a2, load4(h.add(8))), f32x4_mul(a3, load4(h.add(12))));
    let inner = f32x4_add(f32x4_mul(a4, load4(h.add(16))), f32x4_mul(a5, load4(h.add(20))));
    horizontal_sum(f32x4_add(f32x4_add(outer, middle), inner))
}

#[inline(always)]
unsafe fn dot_folded16(x: *const f32, h: *const f32) -> f32 {
    let a0 = f32x4_add(load4(x), reverse(load4(x.add(12))));
    let a1 = f32x4_add(load4(x.add(4)), reverse(load4(x.add(8))));
    horizontal_sum(f32x4_add(f32x4_mul(a0, load4(h)), f32x4_mul(a1, load4(h.add(4)))))
}

#[inline(always)]
unsafe fn dot(x: *const f32, h: *const f32, taps: usize) -> f32 {
    let mut acc = f32x4_splat(0.0);
    let mut k = 0;
    while k < taps {
        acc = f32x4_add(acc, f32x4_mul(load4(x.add(k)), load4(h.add(k))));
        k += 4;
    }
    horizontal_sum(acc)
}

#[inline(always)]
unsafe fn dot_interpolated(x: *const f32, h0: *const f32, h1: *const f32, t: f32, taps: usize) -> f32 {
    let weight = f32x4_splat(t);
    let mut acc = f32x4_splat(0.0);
    let mut k = 0;
    while k < taps {
        let base = load4(h0.add(k));
        let h = f32x4_add(base, f32x4_mul(f32x4_sub(load4(h1.add(k)), base), weight));
        acc = f32x4_add(acc, f32x4_mul(load4(x.add(k)), h));
        k += 4;
    }
    horizontal_sum(acc)
}

unsafe fn filter(s: &mut Stream, n: usize, out: *mut f32) -> Option<usize> {
    let taps = s.taps as usize;
    let history = taps - 1;
    let work = work_ptr();
    ptr::copy_nonoverlapping(s.history.as_ptr(), work, history);

    let l = s.l as u64;
    let m = s.m as u64;
    let (end, step) = match s.kind {
        DECIM => (n as u64, m),
        HALF => (2 * n as u64, 1),
        POLY => (n as u64 * l, m),
        _ => (n as u64, 1),
    };
    let count = if s.acc < end {
        ((end - s.acc + step - 1) / step) as usize
    } else {
        0
    };
    if count > MAX_OUT_SAMPLES {
        return None;
    }

    let h = coef_ptr().add(s.coefs as usize);
    let mut acc = s.acc;
    match s.kind {
        DECIM => {
            for i in 0..count {
                *out.add(i) = dot_folded48(work.add(acc as usize), h);
                acc += step;
            }
        }
        HALF => {
            for i in 0..count {
                let w = work.add((acc >> 1) as usize);
                *out.add(i) = if acc & 1 == 0 { dot_folded16(w, h) } else { *w.add(8) };
                acc += 1;
            }
        }
        POLY => {
            let phases = s.phases as u64;
            for i in 0..count {
                let w = work.add((acc / l) as usize);
                let scaled = (acc % l) * phases;
                let row = h.add((scaled / l) as usize * taps);
                let remainder = scaled % l;
                *out.add(i) = if remainder == 0 {
                    dot(w, row, taps)
                } else {
                    dot_interpolated(w, row, row.add(taps), remainder as f32 / s.l as f32, taps)
                };
                acc += step;
            }
        }
        _ => {
            for i in 0..count {
                *out.add(i) = *work.add(acc as usize);
                acc += 1;
            }
        }
    }

    s.acc = acc - end;
    ptr::copy(work.add(n), s.history.as_mut_ptr(), history);
    Some(count)
}

#[inline(always)]
unsafe fn pack8(p: *const f32) -> v128 {
    i16x8_narrow_i32x4(
        i32x4_trunc_sat_f32x4(f32x4_nearest(load4(p))),
        i32x4_trunc_sat_f32x4(f32x4_nearest(load4(p.add(4)))),
    )
}

unsafe fn quantize(src: *const f32, dst: *mut i16, count: usize) {
    let mut i = 0;
    while i + 8 <= count {
        let packed = pack8(src.add(i));
        v128_store(dst.add(i) as *mut v128, packed);
        i += 8;
    }
    if i < count {
        let mut padded = [0.0f32; 8];
        let mut packed = [0i16; 8];
        ptr::copy_nonoverlapping(src.add(i), padded.as_mut_ptr(), count - i);
        v128_store(packed.as_mut_ptr() as *mut v128, pack8(padded.as_ptr()));
        ptr::copy_nonoverlapping(packed.as_ptr(), dst.add(i), count - i);
    }
}

unsafe fn stream(handle: i32) -> Option<&'static mut Stream> {
    if handle < 0 || handle as usize >= MAX_STREAMS {
        return None;
    }
    let s = &mut (*STREAMS.ptr())[handle as usize];
    if s.kind == FREE {
        None
    } else {
        Some(s)
    }
}

unsafe fn process(handle: i32, n: usize, load: impl FnOnce(*mut f32)) -> Option<usize> {
    if n > MAX_IN_SAMPLES {
        return None;
    }
    let s = stream(handle)?;
    load(work_ptr().add(s.taps as usize - 1));
    let out = out_payload() as *mut f32;
    let count = filter(s, n, out)?;
    quantize(out, out as *mut i16, count);
    Some(count)
}

unsafe fn load_pcm16(n: usize, dst: *mut f32) {
    let src = in_ptr() as *const i16;
    let mut i = 0;
    while i + 8 <= n {
        let v = v128_load(src.add(i) as *const v128);
        v128_store(dst.add(i) as *mut v128, f32x4_convert_i32x4(i32x4_extend_low_i16x8(v)));
        v128_store(dst.add(i + 4) as *mut v128, f32x4_convert_i32x4(i32x4_extend_high_i16x8(v)));
        i += 8;
    }
    while i < n {
        *dst.add(i) = *src.add(i) as f32;
        i += 1;
    }
}

unsafe fn load_f32(n: usize, dst: *mut f32) {
    let src = in_ptr() as *const f32;
    let scale = f32x4_splat(32_768.0);
    let mut i = 0;
    while i + 4 <= n {
        v128_store(dst.add(i) as *mut v128, f32x4_mul(load4(src.add(i)), scale));
        i += 4;
    }
    while i < n {
        *dst.add(i) = *src.add(i) * 32_768.0;
        i += 1;
    }
}

unsafe fn load_g711(n: usize, dst: *mut f32, table: *const i16) {
    let src = in_ptr() as *const u8;
    for i in 0..n {
        *dst.add(i) = *table.add(*src.add(i) as usize) as f32;
    }
}

#[inline(always)]
fn mulaw_codes(x: v128) -> v128 {
    let sign = v128_and(i32x4_shr(x, 31), i32x4_splat(0x80));
    let magnitude = i32x4_add(i32x4_min(i32x4_abs(x), i32x4_splat(32_635)), i32x4_splat(0x84));
    let bits = f32x4_convert_i32x4(magnitude);
    let exponent = i32x4_sub(u32x4_shr(bits, 23), i32x4_splat(134));
    let mantissa = v128_and(u32x4_shr(bits, 19), i32x4_splat(0x0f));
    v128_andnot(
        i32x4_splat(0xff),
        v128_or(sign, v128_or(i32x4_shl(exponent, 4), mantissa)),
    )
}

#[inline(always)]
fn alaw_codes(x: v128) -> v128 {
    let sign = v128_andnot(i32x4_splat(0x80), i32x4_shr(x, 31));
    let magnitude = i32x4_min(i32x4_abs(x), i32x4_splat(32_635));
    let small = i32x4_lt(magnitude, i32x4_splat(256));
    let bits = f32x4_convert_i32x4(magnitude);
    let exponent = v128_andnot(i32x4_sub(u32x4_shr(bits, 23), i32x4_splat(134)), small);
    let mantissa = v128_bitselect(
        v128_and(i32x4_shr(magnitude, 4), i32x4_splat(0x0f)),
        v128_and(u32x4_shr(bits, 19), i32x4_splat(0x0f)),
        small,
    );
    v128_xor(
        v128_or(sign, v128_or(i32x4_shl(exponent, 4), mantissa)),
        i32x4_splat(0x55),
    )
}

#[inline(always)]
unsafe fn encode_block<const ALAW: bool>(src: *const i16, dst: *mut u8) {
    let codes = |x: v128| if ALAW { alaw_codes(x) } else { mulaw_codes(x) };
    let a = v128_load(src as *const v128);
    let b = v128_load(src.add(8) as *const v128);
    let low = i16x8_narrow_i32x4(codes(i32x4_extend_low_i16x8(a)), codes(i32x4_extend_high_i16x8(a)));
    let high = i16x8_narrow_i32x4(codes(i32x4_extend_low_i16x8(b)), codes(i32x4_extend_high_i16x8(b)));
    v128_store(dst as *mut v128, u8x16_narrow_i16x8(low, high));
}

unsafe fn encode_g711<const ALAW: bool>(src: *const i16, dst: *mut u8, n: usize) {
    let mut i = 0;
    while i + 16 <= n {
        encode_block::<ALAW>(src.add(i), dst.add(i));
        i += 16;
    }
    if i < n {
        let mut padded = [0i16; 16];
        let mut codes = [0u8; 16];
        ptr::copy_nonoverlapping(src.add(i), padded.as_mut_ptr(), n - i);
        encode_block::<ALAW>(padded.as_ptr(), codes.as_mut_ptr());
        ptr::copy_nonoverlapping(codes.as_ptr(), dst.add(i), n - i);
    }
}

unsafe fn decode_g711(len: usize, table: *const i16) -> i32 {
    if len * 2 > OUT_BYTES {
        return ERR;
    }
    let src = in_ptr() as *const u8;
    let dst = out_payload() as *mut i16;
    for i in 0..len {
        *dst.add(i) = *table.add(*src.add(i) as usize);
    }
    (len * 2) as i32
}

unsafe fn encode_standalone<const ALAW: bool>(bytes: usize) -> i32 {
    if bytes > IN_BYTES || bytes & 1 != 0 {
        return ERR;
    }
    encode_g711::<ALAW>(in_ptr() as *const i16, out_payload(), bytes >> 1);
    (bytes >> 1) as i32
}

unsafe fn telephony_inbound(handle: i32, len: usize, table: *const i16) -> i32 {
    match process(handle, len, |dst| load_g711(len, dst, table)) {
        Some(count) => (count * 2) as i32,
        None => ERR,
    }
}

unsafe fn telephony_outbound<const ALAW: bool>(handle: i32, bytes: usize) -> i32 {
    if bytes > IN_BYTES || bytes & 1 != 0 {
        return ERR;
    }
    let n = bytes >> 1;
    match process(handle, n, |dst| load_pcm16(n, dst)) {
        Some(count) => {
            encode_g711::<ALAW>(out_payload() as *const i16, out_payload(), count);
            count as i32
        }
        None => ERR,
    }
}

unsafe fn reset(s: &mut Stream) {
    s.acc = 0;
    s.history = [0.0; MAX_TAPS];
}

#[no_mangle]
pub extern "C" fn init_tables() {
    unsafe { ensure_tables() }
}

#[no_mangle]
pub extern "C" fn in_buf_ptr() -> u32 {
    in_ptr() as u32
}

#[no_mangle]
pub extern "C" fn in_buf_len() -> u32 {
    IN_BYTES as u32
}

#[no_mangle]
pub extern "C" fn out_header_ptr() -> u32 {
    OUT_BUF.ptr() as u32
}

#[no_mangle]
pub extern "C" fn out_buf_ptr() -> u32 {
    out_payload() as u32
}

#[no_mangle]
pub extern "C" fn out_buf_len() -> u32 {
    OUT_BYTES as u32
}

#[no_mangle]
pub extern "C" fn resampler_create(in_rate: u32, out_rate: u32) -> i32 {
    if in_rate == 0 || out_rate == 0 {
        return ERR_RATE;
    }
    let divisor = gcd(in_rate, out_rate);
    let l = out_rate / divisor;
    let m = in_rate / divisor;
    let Some(plan) = plan_for(l, m) else {
        return ERR_RATE;
    };
    unsafe {
        let streams = &mut *STREAMS.ptr();
        let Some(handle) = streams.iter().position(|s| s.kind == FREE) else {
            return ERR_FULL;
        };
        let (bank, coefs) = if plan.kind == COPY {
            (MAX_BANKS, 0)
        } else {
            match acquire_bank(l, m, &plan) {
                Some(found) => found,
                None => return ERR_ARENA,
            }
        };
        streams[handle] = Stream {
            kind: plan.kind,
            l,
            m,
            taps: plan.taps as u32,
            phases: plan.phases as u32,
            bank: bank as u32,
            coefs,
            acc: 0,
            history: [0.0; MAX_TAPS],
        };
        handle as i32
    }
}

#[no_mangle]
pub extern "C" fn resampler_reset(handle: i32) -> i32 {
    unsafe {
        match stream(handle) {
            Some(s) => {
                reset(s);
                0
            }
            None => ERR,
        }
    }
}

#[no_mangle]
pub extern "C" fn resampler_align(handle: i32) -> i32 {
    unsafe {
        match stream(handle) {
            Some(s) => {
                reset(s);
                s.acc = match s.kind {
                    DECIM => DECIM_TAPS as u64 / 2,
                    HALF => HALF_TAPS as u64 - 1,
                    POLY => (s.taps as u64 / 2) * s.l as u64,
                    _ => 0,
                };
                0
            }
            None => ERR,
        }
    }
}

#[no_mangle]
pub extern "C" fn resampler_flush(handle: i32) -> i32 {
    unsafe {
        let zeros = match stream(handle) {
            Some(s) => match s.kind {
                DECIM => DECIM_TAPS / 2,
                HALF => HALF_TAPS / 2,
                POLY => s.taps as usize / 2,
                _ => 0,
            },
            None => return ERR,
        };
        let produced = process(handle, zeros, |dst| ptr::write_bytes(dst, 0, zeros));
        if let Some(s) = stream(handle) {
            reset(s);
        }
        match produced {
            Some(count) => (count * 2) as i32,
            None => ERR,
        }
    }
}

#[no_mangle]
pub extern "C" fn resampler_destroy(handle: i32) -> i32 {
    unsafe {
        match stream(handle) {
            Some(s) => {
                if (s.bank as usize) < MAX_BANKS {
                    (*BANKS.ptr())[s.bank as usize].refs -= 1;
                }
                s.kind = FREE;
                0
            }
            None => ERR,
        }
    }
}

#[no_mangle]
pub extern "C" fn resample_pcm16(handle: i32, bytes: u32) -> i32 {
    let bytes = bytes as usize;
    if bytes > IN_BYTES || bytes & 1 != 0 {
        return ERR;
    }
    let n = bytes >> 1;
    unsafe {
        match process(handle, n, |dst| load_pcm16(n, dst)) {
            Some(count) => (count * 2) as i32,
            None => ERR,
        }
    }
}

#[no_mangle]
pub extern "C" fn resample_f32_to_pcm16(handle: i32, bytes: u32) -> i32 {
    let bytes = bytes as usize;
    if bytes > IN_BYTES || bytes & 3 != 0 {
        return ERR;
    }
    let n = bytes >> 2;
    unsafe {
        match process(handle, n, |dst| load_f32(n, dst)) {
            Some(count) => (count * 2) as i32,
            None => ERR,
        }
    }
}

#[no_mangle]
pub extern "C" fn mulaw_decode_pcm16(len: u32) -> i32 {
    unsafe {
        ensure_tables();
        decode_g711(len as usize, MULAW_DECODE.ptr() as *const i16)
    }
}

#[no_mangle]
pub extern "C" fn alaw_decode_pcm16(len: u32) -> i32 {
    unsafe {
        ensure_tables();
        decode_g711(len as usize, ALAW_DECODE.ptr() as *const i16)
    }
}

#[no_mangle]
pub extern "C" fn mulaw_encode_pcm16(bytes: u32) -> i32 {
    unsafe { encode_standalone::<false>(bytes as usize) }
}

#[no_mangle]
pub extern "C" fn alaw_encode_pcm16(bytes: u32) -> i32 {
    unsafe { encode_standalone::<true>(bytes as usize) }
}

#[no_mangle]
pub extern "C" fn twilio_inbound_ulaw_to_pcm16(up_handle: i32, ulaw_bytes: u32) -> i32 {
    unsafe {
        ensure_tables();
        telephony_inbound(up_handle, ulaw_bytes as usize, MULAW_DECODE.ptr() as *const i16)
    }
}

#[no_mangle]
pub extern "C" fn telnyx_inbound_alaw_to_pcm16(up_handle: i32, alaw_bytes: u32) -> i32 {
    unsafe {
        ensure_tables();
        telephony_inbound(up_handle, alaw_bytes as usize, ALAW_DECODE.ptr() as *const i16)
    }
}

#[no_mangle]
pub extern "C" fn twilio_outbound_pcm16_to_ulaw(down_handle: i32, pcm_bytes: u32) -> i32 {
    unsafe { telephony_outbound::<false>(down_handle, pcm_bytes as usize) }
}

#[no_mangle]
pub extern "C" fn telnyx_outbound_pcm16_to_alaw(down_handle: i32, pcm_bytes: u32) -> i32 {
    unsafe { telephony_outbound::<true>(down_handle, pcm_bytes as usize) }
}

#[no_mangle]
pub extern "C" fn pcm16_rms(bytes: u32) -> f64 {
    let bytes = bytes as usize;
    if bytes == 0 || bytes > IN_BYTES || bytes & 1 != 0 {
        return 0.0;
    }
    let n = bytes >> 1;
    let src = in_ptr() as *const i16;
    unsafe {
        let mut wide = i64x2_splat(0);
        let mut i = 0;
        while i + 8 <= n {
            let v = v128_load(src.add(i) as *const v128);
            let squares = i32x4_dot_i16x8(v, v);
            wide = i64x2_add(wide, u64x2_extend_low_u32x4(squares));
            wide = i64x2_add(wide, u64x2_extend_high_u32x4(squares));
            i += 8;
        }
        let mut total = i64x2_extract_lane::<0>(wide) as u64 + i64x2_extract_lane::<1>(wide) as u64;
        while i < n {
            let s = *src.add(i) as i64;
            total += (s * s) as u64;
            i += 1;
        }
        square_root(total as f64 / n as f64) / 32_768.0
    }
}
