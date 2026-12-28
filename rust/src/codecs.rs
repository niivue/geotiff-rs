//! Lossless TIFF codecs plus predictors, one call per tile/strip. Output is
//! capped at the tile's byte size: a stream that would expand further is
//! truncated there (as libtiff reads only what it needs), so a decompression
//! bomb allocates at most one tile.

use std::mem::MaybeUninit;

use fdeflate::Decompressor;

use crate::Error;

/// Decodes `input` (TIFF Compression tag value) into the first `cap` bytes of
/// `out`, which is at least `SLACK` longer. Returns the bytes written.
pub fn decode_into(compression: u32, input: &[u8], out: &mut [u8], cap: usize) -> Result<usize, Error> {
    match compression {
        5 => lzw(input, out, cap),
        8 | 32946 => inflate(input, &mut out[..cap + 1]).map(|written| written.min(cap)),
        32773 => Ok(packbits(input, &mut out[..cap])),
        _ => Err(Error::Unsupported),
    }
}

/// Bytes past the output cap that decoders may overwrite with whole-word copies.
pub const SLACK: usize = 16;

/// `head`: the string's first 8 bytes; the whole string is at `start` in the output.
#[derive(Clone, Copy)]
struct LzwEntry {
    head: u64,
    start: u32,
    len: u32,
}

/// TIFF 6.0 MSB-first 8-bit LZW decoder with early code-size switch. Every
/// string is a run of earlier output, so it is copied by words, not by walking
/// prefixes. Writes up to `SLACK` bytes past `cap`; `out` must hold them.
fn lzw(input: &[u8], out: &mut [u8], cap: usize) -> Result<usize, Error> {
    const CLEAR: usize = 256;
    const EOI: usize = 257;

    assert!(out.len() >= cap + SLACK);
    // Uninitialized past the literals: zeroing 64 KB costs as much as a small strip.
    let mut table = [MaybeUninit::<LzwEntry>::uninit(); 4096];
    for (i, entry) in table.iter_mut().take(EOI + 1).enumerate() {
        entry.write(LzwEntry { head: i as u64, start: 0, len: 1 });
    }
    let dst = out.as_mut_ptr();
    let (mut bits, mut nbits, mut in_pos) = (0u64, 0u32, 0usize); // `bits` is left-aligned
    let (mut width, mut next_code, mut written) = (9u32, 258usize, 0usize);
    let mut prev: Option<LzwEntry> = None; // none since the last Clear

    while written < cap {
        if nbits < width {
            if let Some(chunk) = input.get(in_pos..in_pos + 8) {
                bits |= u64::from_be_bytes(chunk.try_into().unwrap()) >> nbits;
                in_pos += ((63 - nbits) >> 3) as usize;
                nbits |= 56;
            } else {
                while nbits <= 56 && in_pos < input.len() {
                    bits |= (input[in_pos] as u64) << (56 - nbits);
                    in_pos += 1;
                    nbits += 8;
                }
                if nbits < width {
                    break;
                }
            }
        }
        let code = (bits >> (64 - width)) as usize;
        bits <<= width;
        nbits -= width;

        if code & !1 == CLEAR {
            if code == EOI {
                break;
            }
            width = 9;
            next_code = 258;
            prev = None;
            continue;
        }
        // Branches, not arithmetic: they predict well, and data flowing from an entry's
        // length to the next code's width would serialize the loop.
        if let Some(p) = prev {
            if code > next_code {
                return Err(Error::Malformed);
            }
            if next_code < 4096 {
                // A code that names the entry being added starts with the previous string.
                // SAFETY: entries below next_code are written.
                let first = if code == next_code { p.head } else { unsafe { table[code].assume_init_ref().head } };
                let head = if p.len < 8 { p.head | (first & 0xFF) << (8 * p.len) } else { p.head };
                table[next_code].write(LzwEntry { head, start: p.start, len: p.len + 1 });
                next_code += 1;
                if next_code == (1 << width) - 1 && width < 12 {
                    width += 1;
                }
            }
        } else if code > 255 {
            return Err(Error::Malformed);
        }
        // SAFETY: code < next_code now, so its entry is written.
        let entry = unsafe { table[code].assume_init() };
        // SAFETY: written < cap, so 8-byte writes that start before the string's end or
        // cap stay within SLACK. A string is at most one byte longer than its distance
        // back, so when len > 8 it starts at least 8 bytes back.
        unsafe {
            dst.add(written).cast::<u64>().write_unaligned(entry.head.to_le());
            if entry.len > 8 {
                let end = (written + entry.len as usize).min(cap);
                let (mut from, mut to) = (entry.start as usize + 8, written + 8);
                while to < end {
                    dst.add(to).cast::<u64>().write_unaligned(dst.add(from).cast::<u64>().read_unaligned());
                    from += 8;
                    to += 8;
                }
            }
        }
        prev = Some(LzwEntry { start: written as u32, ..entry });
        written += entry.len as usize;
    }
    Ok(written.min(cap))
}

fn inflate(input: &[u8], out: &mut [u8]) -> Result<usize, Error> {
    // A stream that fills `out` (a byte past the cap) is kept, unverified; otherwise
    // its Adler-32 is checked and a truncated stream is an error.
    match Decompressor::new().read(input, out, 0, true) {
        Ok((_, written)) => Ok(written),
        Err(_) => Err(Error::Malformed),
    }
}

fn packbits(input: &[u8], out: &mut [u8]) -> usize {
    let (mut i, mut o) = (0, 0);
    while i < input.len() && o < out.len() {
        let header = input[i] as i8;
        i += 1;
        if header >= 0 {
            let n = (header as usize + 1).min(input.len() - i).min(out.len() - o);
            out[o..o + n].copy_from_slice(&input[i..i + n]);
            i += header as usize + 1;
            o += n;
        } else if header != -128 {
            let Some(&value) = input.get(i) else { break };
            let n = (1 - header as isize) as usize;
            let n = n.min(out.len() - o);
            out[o..o + n].fill(value);
            i += 1;
            o += n;
        }
    }
    o
}

/// Horizontal differencing over `N`-byte words in the file's byte order,
/// chosen at compile time so the loop has no per-sample branch.
macro_rules! accumulate {
    ($data:expr, $row_len:expr, $stride:expr, $t:ty, $from:ident, $to:ident) => {{
        const N: usize = std::mem::size_of::<$t>();
        $data.chunks_exact_mut($row_len).for_each(|row| {
            for i in ($stride * N..row.len()).step_by(N) {
                let prev = <$t>::$from(row[i - $stride * N..i - $stride * N + N].try_into().unwrap());
                let cur = <$t>::$from(row[i..i + N].try_into().unwrap()).wrapping_add(prev);
                row[i..i + N].copy_from_slice(&cur.$to());
            }
        })
    }};
}

/// Undoes TIFF predictor 2 (horizontal) or 3 (floating point) in place, row
/// by row as upstream's predictor.js: rows of `width * stride` samples of
/// `bytes_per_sample` bytes, words in the file's byte order (`little_endian`;
/// upstream PR #543 for predictor 2, and the same for predictor 3's rebuilt
/// words); a short last row is skipped.
pub fn apply_predictor(
    data: &mut [u8],
    predictor: u32,
    width: usize,
    bytes_per_sample: usize,
    stride: usize,
    little_endian: bool,
) {
    let row_len = width * stride * bytes_per_sample;
    if row_len == 0 {
        return;
    }
    match (predictor, bytes_per_sample, little_endian) {
        (2, 1, _) => data.chunks_exact_mut(row_len).for_each(|row| {
            for i in stride..row.len() {
                row[i] = row[i].wrapping_add(row[i - stride]);
            }
        }),
        (2, 2, true) => accumulate!(data, row_len, stride, u16, from_le_bytes, to_le_bytes),
        (2, 2, false) => accumulate!(data, row_len, stride, u16, from_be_bytes, to_be_bytes),
        (2, 4, true) => accumulate!(data, row_len, stride, u32, from_le_bytes, to_le_bytes),
        (2, 4, false) => accumulate!(data, row_len, stride, u32, from_be_bytes, to_be_bytes),
        (3, _, _) => {
            let words = row_len / bytes_per_sample;
            let mut copy = vec![0u8; row_len];
            data.chunks_exact_mut(row_len).for_each(|row| {
                for i in stride..row.len() {
                    row[i] = row[i].wrapping_add(row[i - stride]);
                }
                // Bytes are stored most significant plane first; rebuild words in file order.
                copy.copy_from_slice(row);
                for w in 0..words {
                    for b in 0..bytes_per_sample {
                        let plane = if little_endian { bytes_per_sample - b - 1 } else { b };
                        row[bytes_per_sample * w + b] = copy[plane * words + w];
                    }
                }
            });
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decode(compression: u32, input: &[u8], max_len: usize) -> Result<Vec<u8>, Error> {
        let mut out = vec![0u8; max_len + SLACK];
        let len = decode_into(compression, input, &mut out, max_len)?;
        out.truncate(len);
        Ok(out)
    }

    #[test]
    fn packbits_matches_the_tiff_spec_example() {
        // TIFF 6.0 section 9 example.
        let input = [0xFE, 0xAA, 0x02, 0x80, 0x00, 0x2A, 0xFD, 0xAA, 0x03, 0x80, 0x00, 0x2A, 0x22, 0xF7, 0xAA];
        let want = [
            0xAA, 0xAA, 0xAA, 0x80, 0x00, 0x2A, 0xAA, 0xAA, 0xAA, 0xAA, 0x80, 0x00, 0x2A, 0x22, 0xAA, 0xAA, 0xAA, 0xAA,
            0xAA, 0xAA, 0xAA, 0xAA, 0xAA, 0xAA,
        ];
        assert_eq!(decode(32773, &input, 64).unwrap(), want);
        assert_eq!(decode(32773, &input, 5).unwrap(), want[..5]); // capped
    }

    #[test]
    fn inflate_caps_output_and_rejects_garbage() {
        let zlib = miniz_oxide::deflate::compress_to_vec_zlib(&[7u8; 1000], 6);
        assert_eq!(decode(8, &zlib, 4096).unwrap(), vec![7u8; 1000]);
        assert_eq!(decode(8, &zlib, 10).unwrap(), vec![7u8; 10]);
        assert_eq!(decode(8, &zlib[..zlib.len() - 4], 4096).unwrap_err(), Error::Malformed); // truncated
        assert_eq!(decode(8, &zlib[..zlib.len() - 1], 1000).unwrap_err(), Error::Malformed); // in the checksum
        assert_eq!(decode(8, &[0x78, 0x9C, 0xFF, 0xFF], 10).unwrap_err(), Error::Malformed);
        let mut corrupt = miniz_oxide::deflate::compress_to_vec_zlib(&[7u8; 16], 0);
        corrupt[7] = 99; // a stored byte: still parses, checksum no longer matches
        assert_eq!(decode(8, &corrupt, 16).unwrap_err(), Error::Malformed);
    }

    /// MSB-first TIFF LZW code stream of literal bytes (early code-size change).
    fn lzw_literals(bytes: &[u8], leading_clear: bool) -> Vec<u8> {
        let (mut out, mut acc, mut nbits) = (Vec::new(), 0u64, 0u32);
        let mut put = |code: u32, width: u32| {
            acc = (acc << width) | code as u64;
            nbits += width;
            while nbits >= 8 {
                nbits -= 8;
                out.push((acc >> nbits) as u8);
            }
        };
        let (mut next, mut width) = (258u32, 9u32);
        if leading_clear {
            put(256, 9);
        }
        for (i, &b) in bytes.iter().enumerate() {
            put(b as u32, width);
            if i > 0 && next < 4096 {
                next += 1; // each code after the first adds an entry
            }
            if next + 1 >= (1 << width) && width < 12 {
                width += 1;
            }
        }
        put(257, width);
        if nbits > 0 {
            out.push((acc << (8 - nbits)) as u8);
        }
        out
    }

    #[test]
    fn lzw_without_leading_clear_code() {
        assert_eq!(decode(5, &lzw_literals(b"ABBA", false), 16).unwrap(), b"ABBA");
    }

    #[test]
    fn lzw_keeps_decoding_after_a_full_table() {
        // 5000 literals: the table fills at 4096 entries and no clear follows.
        let bytes: Vec<u8> = (0..5000u32).map(|i| (i * 7 % 251) as u8).collect();
        assert_eq!(decode(5, &lzw_literals(&bytes, true), 8192).unwrap(), bytes);
    }

    #[test]
    fn lzw_codes_that_name_the_entry_being_added() {
        // 97, 258, 259, ...: each code is one byte longer than the last, past 8-byte words.
        let codes = [256u32, 97, 258, 259, 260, 261, 262, 263, 264, 265, 266, 267, 257];
        let bits: String = codes.iter().map(|c| format!("{c:09b}")).collect();
        let input: Vec<u8> = bits.as_bytes().chunks(8).map(|b| {
            u8::from_str_radix(&format!("{:0<8}", std::str::from_utf8(b).unwrap()), 2).unwrap()
        }).collect();
        assert_eq!(decode(5, &input, 100).unwrap(), [97; 66]);
        assert_eq!(decode(5, &input, 60).unwrap(), [97; 60]); // capped inside a string
    }

    #[test]
    fn horizontal_predictor_16_bit() {
        let mut row = [1u8, 0, 2, 0, 3, 0]; // deltas 1,2,3 -> 1,3,6
        apply_predictor(&mut row, 2, 3, 2, 1, true);
        assert_eq!(row, [1, 0, 3, 0, 6, 0]);
        let mut row = [0u8, 1, 0, 255, 0, 2]; // big-endian 1,255,2 -> 1,256,258
        apply_predictor(&mut row, 2, 3, 2, 1, false);
        assert_eq!(row, [0, 1, 1, 0, 1, 2]);
    }
}
