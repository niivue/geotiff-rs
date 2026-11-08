//! WASM decode core for @niivue/geotiff. Raw C ABI: JS copies input into
//! memory from `alloc`, calls a decoder, reads `RESULT`, copies the output out
//! and frees it. Errors are small codes; JS formats messages.

use std::alloc::{alloc as sys_alloc, dealloc as sys_dealloc, Layout};

#[cfg(feature = "core")]
pub mod codecs;
#[cfg(feature = "j2k")]
pub mod jp2k;
#[cfg(feature = "core")]
pub mod jpeg;

/// Error codes shared by every decoder export; JS formats the messages.
#[repr(i32)]
#[derive(Debug, PartialEq)]
pub enum Error {
    Malformed = 1,
    /// A layout or colour model the JS side should handle or report.
    Unsupported = 2,
}

/// [out_ptr, out_len, width, height, components] of the last successful decode.
static mut RESULT: [u32; 5] = [0; 5];

#[no_mangle]
pub extern "C" fn result_ptr() -> *const u32 {
    std::ptr::addr_of!(RESULT) as *const u32
}

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return std::ptr::NonNull::dangling().as_ptr();
    }
    // A size beyond isize::MAX has no valid Layout: report it as out of memory (null).
    match Layout::from_size_align(len, 1) {
        // SAFETY: non-zero size.
        Ok(layout) => unsafe { sys_alloc(layout) },
        Err(_) => std::ptr::null_mut(),
    }
}

#[no_mangle]
pub extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if len != 0 {
        // SAFETY: ptr/len came from `alloc` or a leaked Box<[u8]>.
        unsafe { sys_dealloc(ptr, Layout::from_size_align_unchecked(len, 1)) }
    }
}

/// Hands a decoded buffer to JS. Returns 0 (ok).
fn publish(out: Vec<u8>, width: usize, height: usize, components: usize) -> i32 {
    // A boxed slice's allocation is exactly len bytes, as `dealloc` assumes.
    let out = out.into_boxed_slice();
    let len = out.len();
    let ptr = Box::into_raw(out) as *mut u8;
    // SAFETY: single-threaded.
    unsafe { RESULT = [ptr as u32, len as u32, width as u32, height as u32, components as u32] };
    0
}

/// Decodes an LZW, Deflate or PackBits tile/strip into at most `max_len` bytes,
/// then undoes `predictor` (1 = none) over rows of `width * stride` samples of
/// `bytes_per_sample` bytes in the file's byte order. Returns 0 on success, else an Error code.
#[cfg(feature = "core")]
#[no_mangle]
pub extern "C" fn decode_tile(
    ptr: *const u8,
    len: usize,
    compression: u32,
    max_len: usize,
    predictor: u32,
    width: usize,
    bytes_per_sample: usize,
    stride: usize,
    little_endian: u32,
) -> i32 {
    // SAFETY: JS passes a buffer it obtained from `alloc` and filled.
    let input = unsafe { std::slice::from_raw_parts(ptr, len) };
    match codecs::decode(compression, input, max_len) {
        Ok(mut out) => {
            codecs::apply_predictor(&mut out, predictor, width, bytes_per_sample, stride, little_endian != 0);
            publish(out, 0, 0, 0)
        }
        Err(e) => e as i32,
    }
}

/// Decodes a JPEG 2000 codestream no larger than the TIFF tile. Returns 0 on
/// success, else an Error code.
#[cfg(feature = "j2k")]
#[no_mangle]
pub extern "C" fn decode_j2k(ptr: *const u8, len: usize, max_width: usize, max_height: usize) -> i32 {
    // SAFETY: JS passes a buffer it obtained from `alloc` and filled.
    let input = unsafe { std::slice::from_raw_parts(ptr, len) };
    match jp2k::decode(input, max_width, max_height) {
        Ok((out, w, h, c)) => publish(out, w, h, c),
        Err(e) => e as i32,
    }
}

/// Decodes a complete JPEG stream (JS has already spliced JPEGTables and
/// relabelled RGB ids) no larger than the TIFF tile/strip. Returns 0 on
/// success, else an Error code.
#[cfg(feature = "core")]
#[no_mangle]
pub extern "C" fn decode_jpeg(
    ptr: *const u8,
    len: usize,
    max_width: usize,
    max_height: usize,
    rgb_photometric: u32,
) -> i32 {
    // SAFETY: JS passes a buffer it obtained from `alloc` and filled.
    let input = unsafe { std::slice::from_raw_parts(ptr, len) };
    match jpeg::decode(input, max_width, max_height, rgb_photometric != 0) {
        Ok((out, w, h, c)) => publish(out, w, h, c),
        Err(e) => e as i32,
    }
}
