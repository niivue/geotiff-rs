//! WASM decode core for @niivue/geotiff-rs. Raw C ABI: JS copies input into
//! memory from `alloc`, calls a decoder, reads `RESULT`, copies the output out
//! and frees it. Errors are small codes; JS formats messages.

use std::alloc::{alloc as sys_alloc, dealloc as sys_dealloc, Layout};

#[cfg(target_arch = "wasm32")]
mod baseline;
pub mod codecs;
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

/// Retained tile output buffer (capped at 8 MiB so oversized strips don't stay pinned).
const MAX_SCRATCH: usize = 8 << 20;
static mut SCRATCH: Vec<u8> = Vec::new();

/// Retained JPEG working memory (a 1024 x 1024 4:2:0 tile needs 1.5 MiB).
#[cfg(target_arch = "wasm32")]
const MAX_WORK: usize = 2 << 20;
#[cfg(target_arch = "wasm32")]
static mut BASELINE: Option<baseline::Baseline> = None;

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
    if len == 0 {
        return;
    }
    // SAFETY: single-threaded WASM.
    unsafe {
        let scratch = &mut *std::ptr::addr_of_mut!(SCRATCH);
        if !scratch.is_empty() && ptr == scratch.as_ptr() as *mut u8 {
            if scratch.capacity() > MAX_SCRATCH {
                *scratch = Vec::new();
            }
            return;
        }
        // SAFETY: ptr/len came from `alloc`.
        sys_dealloc(ptr, Layout::from_size_align_unchecked(len, 1));
    }
}

/// Decodes an LZW, Deflate or PackBits tile/strip into at most `max_len` bytes,
/// then undoes `predictor` (1 = none) over rows of `width * stride` samples of
/// `bytes_per_sample` bytes in the file's byte order. Returns 0 on success, else an Error code.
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
    // SAFETY: JS passes a buffer it obtained from `alloc` and filled; single-threaded WASM.
    let input = unsafe { std::slice::from_raw_parts(ptr, len) };
    let scratch = unsafe { &mut *std::ptr::addr_of_mut!(SCRATCH) };
    if scratch.len() < max_len + codecs::SLACK {
        scratch.resize(max_len + codecs::SLACK, 0);
    }
    match codecs::decode_into(compression, input, scratch, max_len) {
        Ok(written) => {
            codecs::apply_predictor(
                &mut scratch[..written],
                predictor,
                width,
                bytes_per_sample,
                stride,
                little_endian != 0,
            );
            let out_ptr = if written == 0 {
                std::ptr::NonNull::dangling().as_ptr()
            } else {
                scratch.as_ptr() as *mut u8
            };
            unsafe { RESULT = [out_ptr as u32, written as u32, 0, 0, 0] };
            0
        }
        Err(e) => {
            if scratch.capacity() > MAX_SCRATCH {
                *scratch = Vec::new();
            }
            e as i32
        }
    }
}

/// Decodes a complete JPEG stream (JS has already spliced JPEGTables and
/// relabelled RGB ids) no larger than the TIFF tile/strip. Returns 0 on
/// success, else an Error code.
#[no_mangle]
pub extern "C" fn decode_jpeg(
    ptr: *const u8,
    len: usize,
    max_width: usize,
    max_height: usize,
    rgb_photometric: u32,
) -> i32 {
    // SAFETY: JS passes a buffer it obtained from `alloc` and filled; single-threaded WASM.
    let input = unsafe { std::slice::from_raw_parts(ptr, len) };
    let scratch = unsafe { &mut *std::ptr::addr_of_mut!(SCRATCH) };
    #[cfg(target_arch = "wasm32")]
    {
        let slot = unsafe { &mut *std::ptr::addr_of_mut!(BASELINE) };
        let baseline = slot.get_or_insert_with(Default::default);
        let decoded = baseline.decode(input, max_width, max_height, scratch);
        if baseline.capacity() > MAX_WORK {
            *slot = None;
        }
        if let Some((w, h, c)) = decoded {
            unsafe { RESULT = [scratch.as_ptr() as u32, (w * h * c) as u32, w as u32, h as u32, c as u32] };
            return 0;
        }
    }
    match jpeg::decode_into(input, max_width, max_height, rgb_photometric != 0, scratch) {
        Ok((out_len, w, h, c)) => {
            let out_ptr = if out_len == 0 {
                std::ptr::NonNull::dangling().as_ptr()
            } else {
                scratch.as_ptr() as *mut u8
            };
            unsafe { RESULT = [out_ptr as u32, out_len as u32, w as u32, h as u32, c as u32] };
            0
        }
        Err(e) => {
            if scratch.capacity() > MAX_SCRATCH {
                *scratch = Vec::new();
            }
            e as i32
        }
    }
}
