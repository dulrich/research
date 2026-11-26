---
created: 2026-11-26
---

# Lock-poisoning fleet study: notes

## Question

Does the Rust code of the fleet's 14 repos carry the lock-poisoning defect class described in Armin Ronacher's post "Abolish Lock Poisoning" (https://lucumr.pocoo.org/2026/11/25/poisoning/), and did any recorded test flake come from a poisoned lock? The post names five shapes: S1 held guard (a `PoisonError` owns the guard, so relocking in the error path or storing the error keeps the mutex held), S2 panic to outage (one panic with a lock held makes every later `lock().unwrap()` panic while the process survives), S3 test cascade (one failing test poisons a shared static), S4 recovery every time (`into_inner()` without `clear_poison`), S5 the same invariant hole without poisoning (`RefCell`, early return).

## Pins (public repos only)

| repo | commit |
|---|---|
| crucible-datapad | 957befcb9c0a12b7fc1ae7ec4627b59ebd060c3c |
| crucible-dev-env | f51d2775cf06835331af03319fc8ca64ca2e14aa |
| crucible-term | e28ca59cb66a6555368af4371e4cea14cabe2658 |
| crucible-tui | 70d274f7e18303e184746dd99ed32294b2f14553 |
| crucible-vault | a7d2e9218135d18ad8b288c93fba8b03713ae0b6 |
| inference-engine | a7363d0f415ba45ccd2fdaafd30617db3c79796c |
| semsearch | 17b39b5a57d1e0e465232119374153c7f5b3c1fc |

The other repos of the study are private and appear only as an aggregate line.

## Method

`inventory.mjs` reads each repo of a manifest at its pinned commit through git plumbing only (`ls-tree`, `cat-file --batch`, `log`, `show`), blanks comments and string/char literals, and scans tracked `*.rs` files. It joins continuation lines, so multi-line chains count. The hand verdicts it applies come from json files passed with `--verdicts`; `verdicts-public.json` here holds the public repos' site and history verdicts.

```
bun inventory.mjs --manifest <repos.json> --out <dir> [--public-out <dir>] --verdicts <file>...
```

Match rules (executable definitions: `bun inventory.mjs --rules` prints them from the same array the scanner uses):

- `T-import` use-tree path resolving to std::sync::{Mutex,RwLock,Condvar,Once,LazyLock,PoisonError,TryLockError,MutexGuard,RwLockReadGuard,RwLockWriteGuard} or std::cell::{LazyCell,RefCell} (grouped, nested and aliased trees flattened); `use std::sync;` / `use std::sync::*` count as module imports
- `T-fq` fully-qualified use of the same names outside a use item: `std::sync::X`, `core::...`, or `sync::X` in a file that imports the `sync` module
- `L-call` `.lock()`, `.read()`, `.write()`, `.try_lock()`, `.try_read()`, `.try_write()`, `.wait*(..)` with zero or condvar arguments, not followed by `.await`; the handler is the tail after the call (whitespace and line breaks joined): unwrap | expect | `?` | unwrap_or_else | ok/map_err/map/is_ok/is_err (converted) | match / if-let / while-let / let-else scrutinee | none (ignored, non-poisoning lock or guard returned)
- `S1` L-call with `?` (guard-bearing candidate until the conversion is read); or an L-call as the scrutinee of match / if let / while let / let-else whose body or else-branch locks the same receiver again (relock)
- `S2` L-call with unwrap/expect (panics on poison); surviving context = inside an `async fn` or `async {}` block, a `spawn`/`spawn_blocking`/thread-spawn argument, or a catch_unwind argument
- `S3` L-call with unwrap/expect inside test code (a #[test]/#[tokio::test] fn, a #[cfg(test)] module, or a tests/ file) on a receiver named by a `static` item of a lock type in the same repo
- `S4` recovery: `unwrap_or_else(.. into_inner ..)`, `PoisonError::into_inner`, `.into_inner()` inside an Err(..)/poison arm, `is_poisoned`; benign (branch only re-takes the guard) vs harmful (branch repeats work) is a hand verdict
- `S5` `.borrow()`/`.borrow_mut()` on a RefCell-importing file and `catch_unwind(`: candidates only, never actionable (not lint targets)
- `F` facade caller: a call to a function whose body holds an S2/S4 site and whose return type names a guard
- `X` exclusions: vendored kit copies (a crates/fleetkit/ or crates/memstat/ directory, counted once at the canonical fleetkit/ and memstat/ trees), vendor/ dirs, frozen trees (the `spikes` directory under a repo's reference tree, and manifest `frozen` entries); strip rules of a public repo's publication manifest decide publishability

Exclusions are named and counted per repo: vendored kit copies (any `crates/fleetkit/` or `crates/memstat/` directory, counted once at the canonical source), `vendor/` directories, and frozen trees (the `spikes` directory under a repo's reference tree, plus optional manifest `frozen` entries). Only crucible-datapad had frozen Rust files (7). Files that are not valid UTF-8 or contain NUL are listed as unreadable and never counted as zero hits; there were none. For public repos a site is publishable only if its path survives the repo's publication manifest (strip list; control-plane directories are always stripped).

Raw counts are syntax hits; actionable counts are the sites a hand read confirmed as S1 guard-bearing, S2 reached by unwinding in a shipped binary, S3 (shared static in tests) or S4-harmful. Non-candidates (converted handlers, swallow-on-poison scrutinees, facade callers, no-handler calls, S5) are counted but never actionable.

## What was tried and learned

- First scan overcounted: string arguments are blanked, so `.read("path")` looked like a zero-argument `.read()`, and common helper names (`read`, `write`, `lock`) matched unrelated functions as facade callers. A seeded random sample of 36 non-actionable hits found 8 misclassified (4 of each cause). Both were fixed (arguments are read from the original text; facade callers need the helper's crate, an import or qualified call, and no same-named local fn), and a second seeded sample of 36 found 0 misclassified. The second sample is the one in the committed counts.
- `if let Ok(x) = m.lock() { .. }` with no else-relock is a swallow-on-poison (the update is silently skipped), tagged C and not S1. No scrutinee site relocks the same receiver, and no `?` on a lock result reaches a guard-holding error: every `x.lock()?` goes through a wrapper (`fn lock(&self) -> Result<Guard, E>`) that maps the error with `map_err` at once. No `PoisonError` is stored in any type or `From` impl at the pins. S1 does not occur.
- Production lock sites are almost all poison-tolerant already: they use `unwrap_or_else(|e| e.into_inner())`, a recovering helper (S4 benign), or a facade. The 41 public S4 sites were read and are all benign: the branch only re-takes the guard, so the recovery never repeats expensive or noisy work.
- S2 candidates (async fn / async block / spawn argument / catch_unwind argument) in shipped code are rare. The ones outside test code run under a release profile of `panic = "abort"` (a panic terminates the process) or in a single-threaded compositor with no catch_unwind. Test-only S2 sites hold local per-test mocks, so a poison cannot cross tests. No actionable S2 was found.
- S3: one public site, a static `WRITES` mutex in the datapad feed end-to-end test. A failing `assert_eq!` holds the temporary guard, so the panic poisons it and the fake-server thread's later `lock().unwrap()` fails. Only one test uses the static, so no cross-test cascade exists today; the hazard is real but limited to that test.
- History: no commit subject names poisoning. Messages matching `poison|PoisonError|flak` plus diffs matching `PoisonError|clear_poison|is_poisoned|into_inner recovery` were mined. Three public commits introduce a poison-tolerant lock policy without describing an incident (insufficient evidence); every named test flake has a non-lock cause (port reuse, fixed sleeps, load timeouts, binary busy, model text). No commit is poison-caused.
- Verdict rules for history: diff-only hits that introduce or port recovering-lock code are "not poison-caused"; nix-flake and planning/documentation hits are "not poison-caused"; a flake recorded without a root cause or diff is "insufficient evidence". The one-line reasons are the author's own words, not commit text.
- Limits: shipped-profile detection reads the nearest workspace `Cargo.toml` `[profile.release]`; `[profile.*]` set in a `.cargo/config.toml` or by a build script would be missed. Panic-surviving context is syntactic (async, spawn, catch_unwind), so a lock reached through a callee invoked from a spawned task is not tagged. S5 is reported as candidates only and is not hand-read.

## Reproducers (repro/)

Each folder under `repro/` has a `run.md` (pin, command, setup, observed output) and, for fleet sites, a `change.diff` taken from a scratch clone at the pinned commit. The crucible-vault workspace needs sibling scratch clones of crucible-tui and semsearch at their pins (path dependencies). Every command ran twice with the same outcome.

- **S1, not reproduced: no site.** Control fixture `repro/s1-fixture/` (plain `rustc`, no Cargo): relocking a poisoned mutex from the failure branch while the `PoisonError` is alive deadlocks (killed by `timeout`) for `match` in editions 2021 and 2024, and for `if let .. else` in edition 2021 only. Edition 2024 drops the `if let` scrutinee before `else`, so that form completes. Learned: the edition matters for the `if let` form; the public workspaces at the pins mix editions.
- **S2, injected:** `repro/s2-crucible-vault/`, the cv-testkit mock HTTP server. A forced panic while `serve_conn` holds `requests` makes every later connection thread panic on `expect("requests lock")` while the accept loop keeps running, and the test thread's `hits()` panics. Not reachable in situ: single-call critical sections in a test-only mock. The crucible-dev-env compositor candidate was not used because a panic there ends the process.
- **S3, in-situ path with an injected failure plus an injected second test:** `repro/s3-crucible-datapad/`. A failing `assert_eq!` over `*WRITES.lock().unwrap()` poisons the static. Correction to the inventory note above: in situ the fake daemon does not hit the poisoned lock afterwards, because the failing test stops sending requests. A second test using `WRITES` passes alone and fails with `PoisonError` after the first fails, so the cascade needs a second user, which the pin does not have.
- **S4, injected, benign:** `repro/s4-crucible-vault/`. After one panic, `is_poisoned()` stays true and the raw `lock()` returns `Err` on every access, so the helpers' `into_inner` branch runs every time; it only re-takes the guard and the data stays intact.
- **S5, hand-read, not reproduced (no hole found):**
  - crucible-dev-env `crates/crucible-login/src/worker/client.rs:88`: `catch_unwind` wraps the forked PAM worker's `worker_main` and the child then calls `_exit`; any state a caught panic leaves behind dies with the child process, and the parent shares no memory with it.
  - crucible-vault `crates/editor/src/pdf/mod.rs:89`: `guarded` catches renderer panics, but the closure creates its `RenderCache` (`Rc<RefCell<..>>`) and parsed document inside itself and captures only the immutable shared bytes, so unwinding drops all of it; nothing outlives the panic.
  - crucible-vault `crates/views/src/db.rs:267`: `RefCell` caches whose entries are inserted in one `borrow_mut().insert` of a fully built `Arc` after the query succeeds; a panic or `?` mid-query returns before the insert, and `RefCell` borrows are released on unwind, so the cache is never left half-written.
