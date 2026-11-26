# S3 test cascade: crucible-datapad feed end-to-end static

- **Label:** in-situ code path with an **injected** failure, plus an **injected** second test. The static `WRITES` and its uses are real; the failing assertion is forced by changing one expected value, and the second test does not exist at the pin.
- **Site:** `crucible-datapad` at `957befcb9c0a12b7fc1ae7ec4627b59ebd060c3c`, `crates/feed/tests/e2e.rs:105` (the static), `:176` (fake daemon push), `:594` and `:634` (test assertions).
- **Setup:** a scratch clone at the pinned commit. `rustc 1.99.1` / `cargo 1.99.1`, package `datapad-feed`, default features, test profile (unwinding; the release profile is `panic = "abort"` but `cargo test` always unwinds). No system packages beyond the toolchain for this test.
- **Change:** `change.diff`: flips one expected `"value"` in the assertion at line 594 (a stand-in for a real regression) and adds `mark_read_z_second_user_of_writes`, which only takes `WRITES.lock().unwrap()`.

## Command

```sh
timeout 120 cargo test -q --manifest-path crates/feed/Cargo.toml --test e2e -- --test-threads=1 mark_read_
timeout 120 cargo test -q --manifest-path crates/feed/Cargo.toml --test e2e -- --test-threads=1 mark_read_z
```

## Observed (two runs of the first command, identical apart from thread ids)

```
mark_read_write_round_trip_and_error_mapping --- FAILED
mark_read_z_second_user_of_writes --- FAILED
---- mark_read_write_round_trip_and_error_mapping stdout ----
thread 'mark_read_write_round_trip_and_error_mapping' panicked at crates/feed/tests/e2e.rs:593:5:
assertion `left == right` failed
  left: [Object {"key": String("read"), "path": String("inbox/one.md"), "value": Bool(true)}, ...]
 right: [Object {"key": String("read"), "path": String("inbox/one.md"), "value": Bool(false)}, ...]
---- mark_read_z_second_user_of_writes stdout ----
thread 'mark_read_z_second_user_of_writes' panicked at crates/feed/tests/e2e.rs:875:19:
called `Result::unwrap()` on an `Err` value: PoisonError { .. }
test result: FAILED. 1 passed; 2 failed; 0 ignored; 0 measured; 7 filtered out; finished in 0.01s
```

Second command (the added test alone): `test result: ok. 1 passed; 0 failed; ...`.

## Reading

`assert_eq!` keeps the `*WRITES.lock().unwrap()` temporary guard alive while it panics, so a failing assertion poisons the static. In situ nothing else is hurt: the failing test stops issuing requests, so the fake daemon never reaches its `WRITES.lock().unwrap()` again, and no other test at the pin touches `WRITES`. Only the injected second test shows the cascade: it passes alone and fails with `PoisonError` after the first fails, which is the blog's S3 shape (cargo PR 12264, deno PR 6567, polars PR 26627, rustc #43155). At the pin it is a latent hazard, not a live cascade.
