# S4 recovery every time: crucible-vault poison-tolerant helpers

- **Label:** **injected** (the panic that poisons the lock is forced in a test; the helpers are unchanged).
- **Site:** `crucible-vault` at `a7d2e9218135d18ad8b288c93fba8b03713ae0b6`, `crates/cv/src/sync.rs:8,13,18` (`lock`, `read`, `write`, each `unwrap_or_else(PoisonError::into_inner)`).
- **Setup:** as for the S2 crucible-vault reproducer (scratch clone at the pin plus sibling `crucible-tui` and `semsearch` clones at their pins). `rustc 1.99.1` / `cargo 1.99.1`, package `cv`, default features, test profile (unwinding).
- **Change:** `change.diff`: a `#[cfg(test)]` module that poisons a `Mutex` and an `RwLock` under `catch_unwind`, then calls the helpers repeatedly.

## Command

```sh
timeout 60 cargo test -q -p cv --lib poison_repro -- --nocapture
```

## Observed (two runs, identical apart from thread ids)

```
access 1: poisoned=true raw_lock_err=true value=1
access 2: poisoned=true raw_lock_err=true value=2
access 3: poisoned=true raw_lock_err=true value=3
thread 'sync::poison_repro::recovery_runs_on_every_access_and_flag_stays_set' panicked at crates/cv/src/sync.rs:44:13:
injected panic while held
.
test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 614 filtered out; finished in 0.00s
```

## Reading

Nothing calls `clear_poison`, so after one panic the flag stays set forever and every later `lock()` takes the `Err` branch and recovers through `into_inner`. The recovery only re-takes the guard: no logging, no rebuild, the data is intact (`value` counts up). This is **S4-benign**: the blog's S4 shape (goose-in-a-pond `8c7e7fe`, librefang `5edca0b`, ox-embed-server #94) without its harm, since those re-ran expensive or noisy recovery work. The module's own comment states why recovery is safe here (every critical section is a single call).
