//! Marker for the incremental compile benchmark.

/// The benchmark harness edits the number on the next line to time an incremental check.
pub fn bench_marker() -> i64 {
    1 // BENCH_MARKER
}

#[cfg(test)]
mod tests {
    #[test]
    fn marker_is_pure() {
        assert_eq!(super::bench_marker(), super::bench_marker());
    }
}
