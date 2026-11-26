# S2 panic to outage: crucible-vault mock HTTP server

- **Label:** **injected.** A `panic!` is forced while `serve_conn` holds the `requests` guard (`crates/cv-testkit/src/http.rs`, the push at the pin's line 278). Not reachable in situ: the critical sections are a single `push`, `clone` or `len`, none of which panics on these inputs, and the code is a test-only mock whose requests are built by the tests themselves.
- **Site:** `crucible-vault` at `a7d2e9218135d18ad8b288c93fba8b03713ae0b6`, `crates/cv-testkit/src/http.rs:209,214,278`. Chosen over the crucible-dev-env compositor candidate because there a panic ends the process (no outage to show), while here each connection runs on its own thread and the accept loop survives a panic, as a pooled server would.
- **Setup:** a scratch clone at the pinned commit, with sibling scratch clones of `crucible-tui` (`70d274f7e18303e184746dd99ed32294b2f14553`) and `semsearch` (`17b39b5a57d1e0e465232119374153c7f5b3c1fc`) because the workspace has path dependencies on them. `rustc 1.99.1` / `cargo 1.99.1`, default features, test profile (unwinding). No system packages beyond the toolchain for this crate.
- **Change:** `change.diff` (applied with `git apply` in the clone): the injected panic on target `/__inject_panic`, and a test `one_panic_poisons_every_later_request`.

## Command

```sh
timeout 60 cargo test -q -p cv-testkit --lib one_panic -- --nocapture
```

## Observed (two runs, identical apart from thread ids)

```
thread '<unnamed>' panicked at crates/cv-testkit/src/http.rs:279:37:
requests lock: PoisonError { .. }
later request 1: reply bytes=0 (server still accepts)
thread '<unnamed>' panicked at crates/cv-testkit/src/http.rs:279:37:
requests lock: PoisonError { .. }
later request 2: reply bytes=0 (server still accepts)
thread '<unnamed>' panicked at crates/cv-testkit/src/http.rs:279:37:
requests lock: PoisonError { .. }
later request 3: reply bytes=0 (server still accepts)
thread 'http::tests::one_panic_poisons_every_later_request' panicked at crates/cv-testkit/src/http.rs:214:30:
requests lock: PoisonError { .. }
test-thread m.hits(): panicked (PoisonError)
.
test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 4 filtered out; finished in 0.00s
```

## Reading

One panic while holding the guard turns every later request into a dropped connection (each connection thread panics on `expect("requests lock")`) while the server keeps accepting, and the test thread's `hits()` panics too. This is the blog's S2 mechanism (RLS PR 492, Mozilla application-services #4661/#4658/PR 4663, Neon #2200: the process survives, every later access fails). It does not match those cases in reachability: here the panic had to be injected, and the code is a test mock.
