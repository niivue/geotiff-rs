use zune_core::bytestream::ZCursor;
use zune_core::colorspace::ColorSpace;
use zune_core::options::DecoderOptions;
use zune_jpeg::JpegDecoder;

use crate::Error;

/// Decodes to interleaved 8-bit samples: gray stays 1 component, YCbCr becomes
/// RGB, RGB ('R','G','B' ids) is passed through. With `rgb_photometric` (TIFF
/// says RGB), a 4-component frame is RGB + alpha: components pass through raw
/// (zune labels it CMYK). Frames larger than the TIFF tile/strip
/// (max_width x max_height) are rejected before allocating.
pub fn decode_into(
    input: &[u8],
    max_width: usize,
    max_height: usize,
    rgb_photometric: bool,
    scratch: &mut Vec<u8>,
) -> Result<(usize, usize, usize, usize), Error> {
    let limits = DecoderOptions::default()
        .set_max_width(max_width)
        .set_max_height(max_height)
        .set_strict_mode(false);
    let mut decoder = JpegDecoder::new_with_options(ZCursor::new(input), limits);
    decoder.decode_headers().map_err(|_| Error::Malformed)?;
    let out_colorspace = match decoder.input_colorspace() {
        Some(ColorSpace::Luma) => ColorSpace::Luma,
        Some(ColorSpace::YCbCr | ColorSpace::RGB) => ColorSpace::RGB,
        Some(ColorSpace::CMYK) if rgb_photometric => ColorSpace::CMYK,
        _ => return Err(Error::Unsupported),
    };
    decoder.set_options(limits.jpeg_set_out_colorspace(out_colorspace));
    let (w, h) = decoder.dimensions().ok_or(Error::Malformed)?;
    let comps = out_colorspace.num_components();
    let out_len = w.checked_mul(h).and_then(|n| n.checked_mul(comps)).ok_or(Error::Malformed)?;
    if scratch.len() < out_len {
        scratch.resize(out_len, 0);
    }
    // zune returns some damaged frames without writing every row: no earlier tile may show.
    scratch[..out_len].fill(0);
    decoder.decode_into(&mut scratch[..out_len]).map_err(|_| Error::Malformed)?;
    Ok((out_len, w, h, comps))
}

#[cfg(test)]
pub fn decode(
    input: &[u8],
    max_width: usize,
    max_height: usize,
    rgb_photometric: bool,
) -> Result<(Vec<u8>, usize, usize, usize), Error> {
    let mut scratch = Vec::new();
    let (len, w, h, c) = decode_into(input, max_width, max_height, rgb_photometric, &mut scratch)?;
    scratch.truncate(len);
    Ok((scratch, w, h, c))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_garbage_without_panic() {
        assert_eq!(decode(&[0xFF, 0xD8, 0xFF, 0xC0, 0, 2], 16, 16, false).unwrap_err(), Error::Malformed);
        assert!(decode(&[], 16, 16, false).is_err());
    }

    #[test]
    fn rejects_frames_larger_than_the_tile() {
        // SOI, SOF0 declaring 65535 x 65535 x 3: must fail at the header, not allocate.
        let sof = [
            0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x11, 0x08, 0xFF, 0xFF, 0xFF, 0xFF, 0x03, 0x01, 0x11,
            0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00, 0xFF, 0xDA,
        ];
        assert_eq!(decode(&sof, 256, 256, false).unwrap_err(), Error::Malformed);
    }
}
