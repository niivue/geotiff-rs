//! Lossless TIFF codecs plus predictors, one call per tile/strip. Output is
//! capped at the tile's byte size: a stream that would expand further is
//! truncated there (as libtiff reads only what it needs), so a decompression
//! bomb allocates at most one tile.

use miniz_oxide::inflate::core::{decompress, inflate_flags, DecompressorOxide};
use miniz_oxide::inflate::TINFLStatus;
use weezl::{decode::Decoder, BitOrder, LzwStatus};

#[repr(i32)]
#[derive(Debug, PartialEq)]
pub enum Error {
    Malformed = 1,
    Unsupported = 2,
}

/// Decodes `input` (TIFF Compression tag value) into at most `max_len` bytes.
pub fn decode(compression: u32, input: &[u8], max_len: usize) -> Result<Vec<u8>, Error> {
    let mut out = vec![0u8; max_len];
    let len = match compression {
        5 => lzw(input, &mut out)?,
        8 | 32946 => inflate(input, &mut out)?,
        32773 => packbits(input, &mut out),
        _ => return Err(Error::Unsupported),
    };
    out.truncate(len);
    Ok(out)
}

fn lzw(input: &[u8], out: &mut [u8]) -> Result<usize, Error> {
    let mut decoder = Decoder::with_tiff_size_switch(BitOrder::Msb, 8);
    let (mut read, mut written) = (0, 0);
    while written < out.len() {
        let r = decoder.decode_bytes(&input[read..], &mut out[written..]);
        read += r.consumed_in;
        written += r.consumed_out;
        match r.status {
            Ok(LzwStatus::Done) => break,
            // Input ran out without an EOI code: keep what decoded (upstream warns and stops).
            Ok(LzwStatus::NoProgress) => break,
            Ok(LzwStatus::Ok) => {}
            Err(_) => return Err(Error::Malformed),
        }
    }
    Ok(written)
}

fn inflate(input: &[u8], out: &mut [u8]) -> Result<usize, Error> {
    let mut state = DecompressorOxide::new();
    // The whole stream is in memory and out is the final buffer. A complete
    // stream must match its Adler-32 (as pako checks); one cut off by the
    // tile-size cap (HasMoreOutput) cannot be verified and is kept.
    let flags = inflate_flags::TINFL_FLAG_PARSE_ZLIB_HEADER
        | inflate_flags::TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF;
    let (status, _, written) = decompress(&mut state, input, out, 0, flags);
    match status {
        TINFLStatus::Done | TINFLStatus::HasMoreOutput | TINFLStatus::NeedsMoreInput => Ok(written),
        _ => Err(Error::Malformed),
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
    fn horizontal_predictor_16_bit() {
        let mut row = [1u8, 0, 2, 0, 3, 0]; // deltas 1,2,3 -> 1,3,6
        apply_predictor(&mut row, 2, 3, 2, 1, true);
        assert_eq!(row, [1, 0, 3, 0, 6, 0]);
        let mut row = [0u8, 1, 0, 255, 0, 2]; // big-endian 1,255,2 -> 1,256,258
        apply_predictor(&mut row, 2, 3, 2, 1, false);
        assert_eq!(row, [0, 1, 1, 0, 1, 2]);
    }
}
