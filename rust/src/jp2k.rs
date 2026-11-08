//! JPEG 2000 tiles (Aperio 33003/33005, TIFF 34712) via hayro-jpeg2000.
//! Raw codestreams with subsampled chroma (Aperio 33003) are treated as YCbCr
//! and converted to RGB by the decoder; 33005 relies on the codestream's MCT.

use crate::Error;
use hayro_jpeg2000::{DecodeSettings, DecoderContext, Image};

/// Decodes to interleaved 8-bit samples (gray or RGB), rejecting frames larger
/// than the TIFF tile (max_width x max_height) before decoding.
pub fn decode(input: &[u8], max_width: usize, max_height: usize) -> Result<(Vec<u8>, usize, usize, usize), Error> {
    let image = Image::new(input, &DecodeSettings::default()).map_err(|_| Error::Malformed)?;
    let (width, height) = (image.width() as usize, image.height() as usize);
    if width > max_width || height > max_height {
        return Err(Error::Malformed);
    }
    // data_u8 would rescale deeper samples to 8 bits behind the TIFF's back.
    if image.has_alpha() || image.original_bit_depth() != 8 || !matches!(image.color_space().num_channels(), 1 | 3) {
        return Err(Error::Unsupported);
    }
    let mut context = DecoderContext::default();
    let decoded = image.decode(&mut context).map_err(|_| Error::Malformed)?;
    // original_bit_depth() is component 0 only; any deeper component would be rescaled too.
    if decoded.components().iter().any(|c| c.bit_depth() != 8) {
        return Err(Error::Unsupported);
    }
    let components = decoded.components().len();
    Ok((decoded.data_u8(), width, height, components))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_garbage_without_panic() {
        assert_eq!(decode(&[0xFF, 0x4F, 0xFF, 0x51, 0, 2], 16, 16).unwrap_err(), Error::Malformed);
        assert!(decode(&[], 16, 16).is_err());
    }

    #[test]
    fn rejects_any_component_deeper_than_8_bits() {
        let stream = include_bytes!("../../test/core/rgb.j2k");
        assert_eq!(decode(stream, 47, 59).unwrap().3, 3);
        // SIZ Ssiz bytes of components 0, 1, 2: precision - 1 (7 -> 15 = 16-bit).
        for offset in [42, 45, 48] {
            let mut deeper = stream.to_vec();
            assert_eq!(deeper[offset], 7);
            deeper[offset] = 15;
            assert_eq!(decode(&deeper, 47, 59).unwrap_err(), Error::Unsupported, "component at {offset}");
        }
    }
}
