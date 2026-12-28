//! SIMD decoder for the JPEGs slides are made of: 8-bit baseline, one scan,
//! gray, RGB or YCbCr 4:4:4/4:2:2/4:2:0. Bit-exact with libjpeg-turbo's
//! defaults (islow IDCT, fancy upsampling). Returns `None` for anything else,
//! damaged data included, and the caller decodes with zune-jpeg instead.

use core::arch::wasm32::*;

/// Largest frame decoded here: whole component planes are held, unlike in zune.
const MAX_PIXELS: usize = 1 << 22;

const ZIGZAG: [u8; 64] = [
    0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21,
    28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54,
    47, 55, 62, 63,
];

const PEEK: u32 = 10;
/// Added to the coefficient index by an end-of-block entry.
const END: u32 = 64;

/// `peek` maps the next `PEEK` bits to value << 16 | index step << 8 | bits used
/// when the code and its magnitude fit, else to symbol << 8 | code length
/// (`LONG`), else to 0 for codes that `limit` resolves.
struct Huffman {
    peek: [u32; 1 << PEEK],
    /// Per length: the first left-aligned 16-bit code past that length, and symbol index minus code.
    limit: [u32; 17],
    delta: [i32; 17],
    symbols: [u8; 256],
}

const LONG: u32 = 1 << 7;

/// Index step for an AC symbol: its zero run and itself.
fn step(symbol: u32) -> u32 {
    if symbol == 0 {
        END
    } else {
        (symbol >> 4) + 1
    }
}

/// JPEG's EXTEND: `size` magnitude bits to a signed value.
fn extend(magnitude: u32, size: u32) -> i32 {
    if size == 0 || magnitude >> (size - 1) != 0 {
        magnitude as i32
    } else {
        magnitude as i32 - (1 << size) + 1
    }
}

impl Huffman {
    /// `None` for symbols outside baseline's: magnitudes past 11 (DC) or 10 (AC)
    /// bits, so two symbols fit one refill, or a zero run without a coefficient.
    fn new(counts: &[u8], symbols: &[u8], max_size: u8) -> Option<Self> {
        let mask = if max_size == 11 { 0xFF } else { 15 }; // DC symbols are sizes alone, without a run
        if symbols.iter().any(|symbol| symbol & mask > max_size || matches!(symbol, 0x10..=0xE0 if symbol & 15 == 0)) {
            return None;
        }
        let mut table =
            Huffman { peek: [0; 1 << PEEK], limit: [0; 17], delta: [0; 17], symbols: [0; 256] };
        table.symbols.get_mut(..symbols.len())?.copy_from_slice(symbols);
        let (mut code, mut index) = (0u32, 0usize);
        for len in 1..=16u32 {
            table.delta[len as usize] = index as i32 - code as i32;
            for _ in 0..counts[len as usize - 1] {
                let symbol = symbols[index] as u32;
                if len <= PEEK {
                    let first = (code << (PEEK - len)) as usize;
                    let size = symbol & 15;
                    for (low, slot) in table.peek.get_mut(first..first + (1 << (PEEK - len)))?.iter_mut().enumerate() {
                        let left = PEEK - len;
                        *slot = if size <= left {
                            let value = extend(low as u32 >> (left - size), size);
                            (value as u32) << 16 | step(symbol) << 8 | (len + size)
                        } else {
                            symbol << 8 | LONG | len
                        };
                    }
                }
                code += 1;
                index += 1;
            }
            if code > 1 << len {
                return None;
            }
            table.limit[len as usize] = code << (16 - len);
            code <<= 1;
        }
        Some(table)
    }
}

/// MSB-first reader over unstuffed entropy data.
struct Bits<'a> {
    data: &'a [u8],
    pos: usize,
    buf: u64,
    count: u32,
}

impl Bits<'_> {
    /// At least 56 bits: two symbols with their magnitudes. `None` well past the end.
    #[inline(always)]
    fn refill(&mut self) -> Option<()> {
        let word = u64::from_be_bytes(self.data.get(self.pos..self.pos + 8)?.try_into().unwrap());
        self.buf |= word >> self.count;
        self.pos += ((63 - self.count) >> 3) as usize;
        self.count |= 56;
        Some(())
    }

    /// Consumes one symbol and its magnitude: (value, index step).
    #[inline(always)]
    fn symbol(&mut self, table: &Huffman) -> Option<(i32, u32)> {
        let entry = table.peek[(self.buf >> (64 - PEEK)) as usize];
        if entry & LONG == 0 && entry != 0 {
            self.skip(entry & 63);
            return Some((entry as i32 >> 16, entry >> 8 & 0xFF));
        }
        self.long_symbol(table, entry)
    }

    #[inline(always)]
    fn long_symbol(&mut self, table: &Huffman, entry: u32) -> Option<(i32, u32)> {
        let (symbol, len) = if entry != 0 {
            (entry >> 8, entry & 63)
        } else {
            let next = (self.buf >> 48) as u32;
            let len = (PEEK as usize + 1..17).find(|&len| next < table.limit[len])?;
            let index = (next >> (16 - len)) as i32 + table.delta[len];
            (*table.symbols.get(index as usize)? as u32, len as u32)
        };
        self.skip(len);
        let size = symbol & 15;
        let magnitude = (self.buf >> 1 >> (63 - size)) as u32;
        self.skip(size);
        Some((extend(magnitude, size), step(symbol)))
    }

    #[inline(always)]
    fn skip(&mut self, n: u32) {
        self.buf <<= n;
        self.count -= n;
    }
}

/// Decodes and dequantizes one block into natural order. Returns whether any AC
/// coefficient is set.
#[inline(always)]
fn read_block(
    bits: &mut Bits,
    component: &mut Component,
    dc: &Huffman,
    ac: &Huffman,
    quant: &[i16; 64],
    block: &mut [i16; 64],
) -> Option<bool> {
    bits.refill()?;
    let (diff, _) = bits.symbol(dc)?;
    component.dc = component.dc.wrapping_add(diff);
    block[0] = (component.dc as i16).wrapping_mul(quant[0]);
    let mut k = 0u32; // index of the last coefficient read
    let (mut value, mut skip) = bits.symbol(ac)?;
    if skip == END {
        return Some(false);
    }
    loop {
        k += skip;
        if k > 63 {
            return None; // a run past the block
        }
        block[ZIGZAG[k as usize] as usize] = (value as i16).wrapping_mul(quant[k as usize]);
        if k == 63 {
            return Some(true);
        }
        if bits.count < 32 {
            bits.refill()?;
        }
        (value, skip) = bits.symbol(ac)?;
        if skip == END {
            return Some(true);
        }
    }
}

#[inline(always)]
fn transpose(r: [v128; 8]) -> [v128; 8] {
    let lo = |a, b| i16x8_shuffle::<0, 8, 1, 9, 2, 10, 3, 11>(a, b);
    let hi = |a, b| i16x8_shuffle::<4, 12, 5, 13, 6, 14, 7, 15>(a, b);
    // Three rounds of interleaving row i with row i + 4.
    let round = |r: [v128; 8]| {
        [
            lo(r[0], r[4]),
            hi(r[0], r[4]),
            lo(r[1], r[5]),
            hi(r[1], r[5]),
            lo(r[2], r[6]),
            hi(r[2], r[6]),
            lo(r[3], r[7]),
            hi(r[3], r[7]),
        ]
    };
    round(round(round(r)))
}

/// One pass of libjpeg's islow IDCT (jidctint.c) over eight lanes.
#[inline(always)]
fn idct_pass<const SHIFT: u32>(r: [v128; 8]) -> [v128; 8] {
    // Sum of two products per 32-bit lane: a * x + b * y.
    let dot = |ab: v128, x: i32, y: i32| i32x4_dot_i16x8(ab, i32x4_splat(y << 16 | x & 0xFFFF));
    let lo = |a, b| i16x8_shuffle::<0, 8, 1, 9, 2, 10, 3, 11>(a, b);
    let hi = |a, b| i16x8_shuffle::<4, 12, 5, 13, 6, 14, 7, 15>(a, b);
    let half = |pair: &dyn Fn(v128, v128) -> v128, widen: &dyn Fn(v128) -> v128| {
        let p26 = pair(r[2], r[6]);
        let tmp3 = dot(p26, 4433 + 6270, 4433);
        let tmp2 = dot(p26, 4433, 4433 - 15137);
        let tmp0 = i32x4_shl(widen(i16x8_add(r[0], r[4])), 13);
        let tmp1 = i32x4_shl(widen(i16x8_sub(r[0], r[4])), 13);
        let even = [i32x4_add(tmp0, tmp3), i32x4_add(tmp1, tmp2), i32x4_sub(tmp1, tmp2), i32x4_sub(tmp0, tmp3)];
        let z34 = pair(i16x8_add(r[7], r[3]), i16x8_add(r[5], r[1]));
        let z3 = dot(z34, 9633 - 16069, 9633);
        let z4 = dot(z34, 9633, 9633 - 3196);
        let p71 = pair(r[7], r[1]);
        let p53 = pair(r[5], r[3]);
        let odd = [
            i32x4_add(dot(p71, -7373, 12299 - 7373), z4),
            i32x4_add(dot(p53, -20995, 25172 - 20995), z3),
            i32x4_add(dot(p53, 16819 - 20995, -20995), z4),
            i32x4_add(dot(p71, 2446 - 7373, -7373), z3),
        ];
        let round = i32x4_splat(1 << (SHIFT - 1));
        let mut out = [round; 8];
        for i in 0..4 {
            let sum = i32x4_add(even[i], round);
            out[i] = i32x4_shr(i32x4_add(sum, odd[i]), SHIFT);
            out[7 - i] = i32x4_shr(i32x4_sub(sum, odd[i]), SHIFT);
        }
        out
    };
    let low = half(&lo, &|v| i32x4_extend_low_i16x8(v));
    let high = half(&hi, &|v| i32x4_extend_high_i16x8(v));
    core::array::from_fn(|i| i16x8_narrow_i32x4(low[i], high[i]))
}

/// Inverse DCT of `block` into 8 rows of `out`.
#[inline(always)]
fn idct(block: &[i16; 64], out: &mut [u8], stride: usize) {
    assert!(out.len() >= 7 * stride + 8);
    // SAFETY: `block` holds 8 vectors.
    let rows = core::array::from_fn(|i| unsafe { v128_load(block.as_ptr().add(8 * i).cast()) });
    let out_rows = transpose(idct_pass::<18>(transpose(idct_pass::<11>(rows))));
    let bias = i8x16_splat(-128);
    for i in 0..4 {
        let pair = v128_xor(i8x16_narrow_i16x8(out_rows[2 * i], out_rows[2 * i + 1]), bias);
        // SAFETY: checked above: 8 bytes in each of 8 rows.
        unsafe {
            v128_store64_lane::<0>(pair, out.as_mut_ptr().add(2 * i * stride).cast());
            v128_store64_lane::<1>(pair, out.as_mut_ptr().add((2 * i + 1) * stride).cast());
        }
    }
}

/// The IDCT of a block with only a DC coefficient.
#[inline(always)]
fn fill(dc: i16, out: &mut [u8], stride: usize) {
    let value = (((dc as i32 + 4) >> 3) + 128).clamp(0, 255) as u8;
    for row in out.chunks_mut(stride).take(8) {
        row[..8].fill(value);
    }
}

#[derive(Clone, Copy, Default)]
struct Component {
    id: u8,
    h: usize,
    v: usize,
    quant: usize,
    dc_table: usize,
    ac_table: usize,
    dc: i32,
    /// Plane offset and row length, padded to whole MCUs.
    offset: usize,
    stride: usize,
}

#[derive(Default)]
struct Frame {
    width: usize,
    height: usize,
    components: [Component; 3],
    n: usize,
    restart: usize,
}

/// Copies entropy data from `at` up to the next marker, dropping stuffed zeros,
/// and appends zeros to decode past the end. Returns the marker's position.
fn unstuff(input: &[u8], mut at: usize, out: &mut Vec<u8>) -> usize {
    out.clear();
    loop {
        let rest = &input[at..];
        // Vectors without a 0xFF are copied whole.
        let mut n = 0;
        out.reserve(rest.len() + 32);
        while n + 16 <= rest.len() {
            // SAFETY: 16 readable bytes, and `out` has room for all of `rest`.
            unsafe {
                let v = v128_load(rest.as_ptr().add(n).cast());
                v128_store(out.as_mut_ptr().add(out.len() + n).cast(), v);
                let mask = u8x16_bitmask(u8x16_eq(v, u8x16_splat(0xFF)));
                if mask != 0 {
                    n += mask.trailing_zeros() as usize;
                    break;
                }
            }
            n += 16;
        }
        // SAFETY: those bytes were written above.
        unsafe { out.set_len(out.len() + n) };
        while n < rest.len() && rest[n] != 0xFF {
            out.push(rest[n]);
            n += 1;
        }
        at += n;
        if input.get(at + 1) != Some(&0) {
            break;
        }
        out.push(0xFF);
        at += 2;
    }
    out.extend_from_slice(&[0; 16]);
    at
}

/// Working memory kept between tiles, and the last JPEGTables' Huffman codes.
#[derive(Default)]
pub struct Baseline {
    data: Vec<u8>,
    planes: Vec<u8>,
    rows: Vec<u8>,
    /// DHT bytes (class and id, counts, symbols) with the table built from them.
    tables: [Option<(Vec<u8>, Box<Huffman>)>; 4],
}

impl Baseline {
    /// Bytes held between tiles.
    pub fn capacity(&self) -> usize {
        self.data.capacity() + self.planes.capacity() + self.rows.capacity()
    }

    /// Decodes into `out`, returning (length, width, height, components). With `rgba`,
    /// colour is written as four bytes per pixel, alpha 255; components stay 3.
    pub fn decode(
        &mut self,
        input: &[u8],
        max_width: usize,
        max_height: usize,
        rgba: bool,
        out: &mut Vec<u8>,
    ) -> Option<(usize, usize, usize, usize)> {
        let mut frame = Frame::default();
        let mut quant = [[0i16; 64]; 4];
        let (mut have_quant, mut have_tables) = (0u32, 0u32);
        if input.get(..2)? != [0xFF, 0xD8] {
            return None;
        }
        let mut at = 2;
        loop {
            let &[0xFF, marker, hi, lo] = input.get(at..at + 4)? else { return None };
            let len = u16::from_be_bytes([hi, lo]) as usize;
            let mut body = input.get(at + 4..at + 2 + len)?;
            at += 2 + len;
            match marker {
                0xDB => {
                    while let [spec @ 0..=3, rest @ ..] = body {
                        let table = rest.get(..64)?;
                        quant[*spec as usize] = core::array::from_fn(|i| table[i] as i16);
                        have_quant |= 1 << spec;
                        body = &rest[64..];
                    }
                    if !body.is_empty() {
                        return None;
                    }
                }
                0xC4 => {
                    while let [spec, rest @ ..] = body {
                        let slot = match spec {
                            0x00 | 0x01 | 0x10 | 0x11 => (spec >> 4) * 2 + (spec & 1),
                            _ => return None,
                        } as usize;
                        let n = rest.get(..16)?.iter().map(|&n| n as usize).sum::<usize>();
                        let bytes = body.get(..17 + n)?;
                        if self.tables[slot].as_ref().map_or(true, |(key, _)| key != bytes) {
                            let table = Huffman::new(&bytes[1..17], &bytes[17..], if slot < 2 { 11 } else { 10 })?;
                            self.tables[slot] = Some((bytes.to_vec(), Box::new(table)));
                        }
                        have_tables |= 1 << slot;
                        body = &body[17 + n..];
                    }
                }
                0xC0 => {
                    let &[8, h1, h0, w1, w0, n @ (1 | 3), ref specs @ ..] = body else { return None };
                    frame.height = u16::from_be_bytes([h1, h0]) as usize;
                    frame.width = u16::from_be_bytes([w1, w0]) as usize;
                    frame.n = n as usize;
                    if frame.width == 0
                        || frame.height == 0
                        || frame.width > max_width
                        || frame.height > max_height
                        || frame.width * frame.height > MAX_PIXELS
                        || specs.len() != 3 * frame.n
                    {
                        return None;
                    }
                    for (component, spec) in frame.components.iter_mut().zip(specs.chunks_exact(3)) {
                        *component = Component {
                            id: spec[0],
                            h: spec[1] as usize >> 4,
                            v: spec[1] as usize & 15,
                            quant: spec[2] as usize,
                            ..Default::default()
                        };
                    }
                }
                0xDD => frame.restart = u16::from_be_bytes(body.try_into().ok()?) as usize,
                0xDA => {
                    let (&n, specs) = body.split_first()?;
                    if n == 0 || n as usize != frame.n || specs.len() != 2 * frame.n + 3 {
                        return None;
                    }
                    for (component, spec) in frame.components[..frame.n].iter_mut().zip(specs.chunks_exact(2)) {
                        component.dc_table = spec[1] as usize >> 4;
                        component.ac_table = 2 + (spec[1] as usize & 15);
                        if component.id != spec[0]
                            || component.dc_table > 1
                            || component.ac_table > 3
                            || component.quant > 3
                            || have_quant >> component.quant & 1 == 0
                            || have_tables >> component.dc_table & 1 == 0
                            || have_tables >> component.ac_table & 1 == 0
                        {
                            return None;
                        }
                    }
                    break;
                }
                // Application data and comments, except Adobe's colour transform.
                0xE0..=0xED | 0xEF | 0xFE => {}
                _ => return None,
            }
        }

        let [y, cb, cr] = &mut frame.components;
        if frame.n == 1 {
            (y.h, y.v) = (1, 1); // a single component is never interleaved
        } else if [cb.h, cb.v, cr.h, cr.v] != [1; 4] || !matches!((y.h, y.v), (1, 1) | (2, 1) | (2, 2)) {
            return None;
        }
        let rgb = [y.id, cb.id, cr.id] == *b"RGB";
        if rgb && y.h != 1 {
            return None;
        }
        self.read_planes(input, at, &mut frame, &quant)?;

        let (w, h, n) = (frame.width, frame.height, frame.n);
        let len = w * h * if rgba && n == 3 { 4 } else { n };
        if out.len() < len {
            out.resize(len, 0);
        }
        if rgba {
            self.write_pixels::<4>(&frame, rgb, &mut out[..len]);
        } else {
            self.write_pixels::<3>(&frame, rgb, &mut out[..len]);
        }
        Some((len, w, h, n))
    }

    fn read_planes(&mut self, input: &[u8], mut at: usize, frame: &mut Frame, quant: &[[i16; 64]; 4]) -> Option<()> {
        let (h_max, v_max) = (frame.components[0].h, frame.components[0].v);
        let across = frame.width.div_ceil(8 * h_max);
        let down = frame.height.div_ceil(8 * v_max);
        let mut size = 0;
        for component in &mut frame.components[..frame.n] {
            component.offset = size;
            component.stride = across * component.h * 8;
            size += component.stride * down * component.v * 8;
        }
        if self.planes.len() < size {
            self.planes.resize(size, 0);
        }

        let Baseline { data, planes, tables, .. } = self;
        let table = |i: usize| &tables[i].as_ref().unwrap().1;
        let total = across * down;
        let interval = if frame.restart == 0 { total } else { frame.restart };
        let mut block = [0i16; 64];
        let mut mcu = 0;
        while mcu < total {
            if mcu > 0 {
                // Between intervals: RSTn.
                if !matches!(input.get(at..at + 2)?, [0xFF, 0xD0..=0xD7]) {
                    return None;
                }
                at += 2;
            }
            at = unstuff(input, at, data);
            let mut bits = Bits { data, pos: 0, buf: 0, count: 0 };
            for component in &mut frame.components {
                component.dc = 0;
            }
            for mcu in mcu..total.min(mcu + interval) {
                let (column, row) = (mcu % across, mcu / across);
                for component in &mut frame.components[..frame.n] {
                    let (dc, ac) = (table(component.dc_table), table(component.ac_table));
                    for v in 0..component.v {
                        for h in 0..component.h {
                            let ac_set = read_block(&mut bits, component, dc, ac, &quant[component.quant], &mut block)?;
                            let stride = component.stride;
                            let first = component.offset
                                + (row * component.v + v) * 8 * stride
                                + (column * component.h + h) * 8;
                            let target = &mut planes[first..first + 7 * stride + 8];
                            if ac_set {
                                idct(&block, target, stride);
                                block = [0; 64];
                            } else {
                                fill(block[0], target, stride);
                            }
                        }
                    }
                }
            }
            // The zeros appended to `data` were not decoded as codes.
            if 8 * bits.pos - bits.count as usize > 8 * (data.len() - 16) {
                return None;
            }
            mcu += interval;
        }
        Some(())
    }

    /// `N` is the bytes per colour pixel: RGB or opaque RGBA.
    fn write_pixels<const N: usize>(&mut self, frame: &Frame, rgb: bool, out: &mut [u8]) {
        let [y, cb, cr] = frame.components;
        let plane = |c: Component, row: usize| &self.planes[c.offset + row * c.stride..][..c.stride];
        let row_bytes = frame.width * if frame.n == 1 { 1 } else { N };
        if frame.n == 1 {
            for (i, row) in out.chunks_exact_mut(row_bytes).enumerate() {
                row.copy_from_slice(&plane(y, i)[..frame.width]);
            }
            return;
        }
        let padded = frame.width.next_multiple_of(16);
        // Two upsampled chroma rows, their input (16-bit, with margins), and a whole last vector of pixels.
        self.rows.resize(2 * padded + 2 * (padded + 32) + 16 * N, 0);
        let (chroma, rest) = self.rows.split_at_mut(2 * padded);
        let (sums, tail) = rest.split_at_mut(2 * (padded + 32));
        let (cb_row, cr_row) = chroma.split_at_mut(padded);
        let chroma_width = frame.width.div_ceil(y.h);
        let chroma_height = frame.height.div_ceil(y.v);
        for (i, row) in out.chunks_exact_mut(row_bytes).enumerate() {
            for (c, up) in [(cb, &mut *cb_row), (cr, &mut *cr_row)] {
                if y.h == 1 {
                    break; // full size already
                }
                let near = i / y.v;
                // The nearest other chroma row; at the edges the row itself.
                let far = if y.v == 1 {
                    near
                } else if i % 2 == 0 {
                    near.saturating_sub(1)
                } else {
                    (near + 1).min(chroma_height - 1)
                };
                upsample(&plane(c, near)[..chroma_width], &plane(c, far)[..chroma_width], y.v == 2, sums, up);
            }
            let luma = plane(y, i);
            let (blue, red) = if y.h == 1 { (plane(cb, i), plane(cr, i)) } else { (&*cb_row, &*cr_row) };
            // Whole vectors go straight to the output; the last one may need the tail.
            for x in (0..frame.width).step_by(16) {
                let mut load = [0u8; 16];
                let mut vector = |src: &[u8]| match src.get(x..x + 16) {
                    // SAFETY: 16 readable bytes.
                    Some(s) => unsafe { v128_load(s.as_ptr().cast()) },
                    None => {
                        load[..src.len() - x].copy_from_slice(&src[x..]);
                        unsafe { v128_load(load.as_ptr().cast()) }
                    }
                };
                let (l, b, r) = (vector(luma), vector(blue), vector(red));
                let pixels = if rgb { [l, b, r] } else { to_rgb(l, b, r) };
                let store = if N == 4 { store_rgba } else { store_rgb };
                match row.get_mut(N * x..N * (x + 16)) {
                    Some(target) => store(pixels, target),
                    None => {
                        store(pixels, tail);
                        let n = row_bytes - N * x;
                        row[N * x..].copy_from_slice(&tail[..n]);
                    }
                }
            }
        }
    }
}

/// libjpeg's fancy (triangle filter) upsampling of one row, doubling its width.
/// `sums` is scratch for 16-bit samples; `out` holds the width rounded up to 16.
fn upsample(near: &[u8], far: &[u8], vertical: bool, sums: &mut [u8], out: &mut [u8]) {
    let n = near.len();
    if n <= 2 {
        // libjpeg replicates such narrow components, without blending rows.
        for (i, o) in out.iter_mut().take(2 * n).enumerate() {
            *o = near[i / 2];
        }
        return;
    }
    let sums = sums.as_mut_ptr().cast::<u16>();
    // SAFETY: the caller sizes `sums` for out.len() + 32 bytes per 16-bit half
    // width plus margins, and `out` for whole vectors of 2 * n.
    unsafe {
        let at = sums.add(8);
        if vertical {
            for i in 0..n {
                at.add(i).write_unaligned(3 * near[i] as u16 + far[i] as u16);
            }
        } else {
            for i in 0..n {
                at.add(i).write_unaligned(near[i] as u16);
            }
        }
        // At the ends the filter sees the edge sample itself.
        at.sub(1).write_unaligned(at.read_unaligned());
        at.add(n).write_unaligned(at.add(n - 1).read_unaligned());
        let (shift, even, odd) = if vertical { (4, 8, 7) } else { (2, 1, 2) };
        for x in (0..n).step_by(8) {
            if 2 * x + 16 > out.len() {
                break;
            }
            let this = v128_load(at.add(x).cast());
            let three = i16x8_add(this, i16x8_shl(this, 1));
            let left = i16x8_add(three, v128_load(at.add(x).sub(1).cast()));
            let right = i16x8_add(three, v128_load(at.add(x + 1).cast()));
            let left = u16x8_shr(i16x8_add(left, i16x8_splat(even)), shift);
            let right = u16x8_shr(i16x8_add(right, i16x8_splat(odd)), shift);
            v128_store(out.as_mut_ptr().add(2 * x).cast(), v128_or(left, i16x8_shl(right, 8)));
        }
    }
}

/// libjpeg's YCbCr to RGB, rounded as its 16-bit fixed point is.
#[inline(always)]
fn to_rgb(y: v128, cb: v128, cr: v128) -> [v128; 3] {
    let half = |y: v128, cb: v128, cr: v128| {
        let bias = i16x8_splat(128);
        let (cb, cr) = (i16x8_sub(cb, bias), i16x8_sub(cr, bias));
        // 1.402 = 1 + 13173 / 32768 and 1.772 = 2 - 7471 / 32768: exact for all 256 values.
        let r = i16x8_add(i16x8_add(y, cr), i16x8_q15mulr_sat(cr, i16x8_splat(13173)));
        let b = i16x8_add(i16x8_add(y, i16x8_shl(cb, 1)), i16x8_q15mulr_sat(cb, i16x8_splat(-7471)));
        // -0.34414 cb - 0.71414 cr, the latter as -cr + 0.28586 cr to fit 16 bits.
        let k = i32x4_splat(18734 << 16 | (-22554 & 0xFFFF));
        let round = i32x4_splat(1 << 15);
        let lo = i32x4_dot_i16x8(i16x8_shuffle::<0, 8, 1, 9, 2, 10, 3, 11>(cb, cr), k);
        let hi = i32x4_dot_i16x8(i16x8_shuffle::<4, 12, 5, 13, 6, 14, 7, 15>(cb, cr), k);
        let g = i16x8_narrow_i32x4(i32x4_shr(i32x4_add(lo, round), 16), i32x4_shr(i32x4_add(hi, round), 16));
        [r, i16x8_add(i16x8_sub(y, cr), g), b]
    };
    let low = |v| u16x8_extend_low_u8x16(v);
    let high = |v| u16x8_extend_high_u8x16(v);
    let a = half(low(y), low(cb), low(cr));
    let b = half(high(y), high(cb), high(cr));
    [u8x16_narrow_i16x8(a[0], b[0]), u8x16_narrow_i16x8(a[1], b[1]), u8x16_narrow_i16x8(a[2], b[2])]
}

/// Interleaves 16 pixels into 48 bytes.
#[inline(always)]
fn store_rgb([r, g, b]: [v128; 3], out: &mut [u8]) {
    let out = &mut out[..48];
    let rg0 = i8x16_shuffle::<0, 16, 0, 1, 17, 0, 2, 18, 0, 3, 19, 0, 4, 20, 0, 5>(r, g);
    let rg1 = i8x16_shuffle::<21, 0, 6, 22, 0, 7, 23, 0, 8, 24, 0, 9, 25, 0, 10, 26>(r, g);
    let rg2 = i8x16_shuffle::<0, 11, 27, 0, 12, 28, 0, 13, 29, 0, 14, 30, 0, 15, 31, 0>(r, g);
    let v0 = i8x16_shuffle::<0, 1, 16, 3, 4, 17, 6, 7, 18, 9, 10, 19, 12, 13, 20, 15>(rg0, b);
    let v1 = i8x16_shuffle::<0, 21, 2, 3, 22, 5, 6, 23, 8, 9, 24, 11, 12, 25, 14, 15>(rg1, b);
    let v2 = i8x16_shuffle::<26, 1, 2, 27, 4, 5, 28, 7, 8, 29, 10, 11, 30, 13, 14, 31>(rg2, b);
    // SAFETY: `out` is 48 bytes.
    unsafe {
        v128_store(out.as_mut_ptr().cast(), v0);
        v128_store(out.as_mut_ptr().add(16).cast(), v1);
        v128_store(out.as_mut_ptr().add(32).cast(), v2);
    }
}

/// Interleaves 16 pixels into 64 bytes, alpha 255.
#[inline(always)]
fn store_rgba([r, g, b]: [v128; 3], out: &mut [u8]) {
    let out = &mut out[..64];
    let a = u8x16_splat(255);
    let low = |x, y| i8x16_shuffle::<0, 16, 1, 17, 2, 18, 3, 19, 4, 20, 5, 21, 6, 22, 7, 23>(x, y);
    let high = |x, y| i8x16_shuffle::<8, 24, 9, 25, 10, 26, 11, 27, 12, 28, 13, 29, 14, 30, 15, 31>(x, y);
    for (i, (rg, ba)) in [(low(r, g), low(b, a)), (high(r, g), high(b, a))].into_iter().enumerate() {
        // SAFETY: `out` is 64 bytes.
        unsafe {
            let at = out.as_mut_ptr().add(32 * i);
            v128_store(at.cast(), i16x8_shuffle::<0, 8, 1, 9, 2, 10, 3, 11>(rg, ba));
            v128_store(at.add(16).cast(), i16x8_shuffle::<4, 12, 5, 13, 6, 14, 7, 15>(rg, ba));
        }
    }
}
