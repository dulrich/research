# Lock-poisoning fleet study: one latent test-static site, no live defect, at the pins

Armin Ronacher's post [Abolish Lock Poisoning](https://lucumr.pocoo.org/2026/11/25/poisoning/) names five defect shapes around Rust's poisoning locks. Across seven public Rust repos at pinned commits, no shape occurs in an outage- or deadlock-causing form. The only actionable occurrence is one latent S3 site, a single-test static in crucible-datapad (`crates/feed/tests/e2e.rs`) that cannot cascade today, because only that one test uses the static; a reproducer shows the cascade only once a second test is added. 0 of 70 recorded history commits that mention poisoning or flakes were poison-caused (64 not, 6 insufficient evidence). Nothing was adopted: that one site meets the letter of the evidence threshold for a fleet-wide shim and ban (a banned lock reached by unwinding in a test), but with a single test user it cannot cascade today, so the study was closed as negative and the shim and ban are described below but not built.

Rigor: counts are exact at the pins under the stated match rules (syntax hits plus hand reads, precision sample 0 of 36 misclassified); reproducer outcomes are observed results of two identical runs each. Nothing here is a timing claim.

## Method

**Pins** (public repos only):

| repo | commit |
|---|---|
| crucible-datapad | `957befcb9c0a12b7fc1ae7ec4627b59ebd060c3c` |
| crucible-dev-env | `f51d2775cf06835331af03319fc8ca64ca2e14aa` |
| crucible-term | `e28ca59cb66a6555368af4371e4cea14cabe2658` |
| crucible-tui | `70d274f7e18303e184746dd99ed32294b2f14553` |
| crucible-vault | `a7d2e9218135d18ad8b288c93fba8b03713ae0b6` |
| inference-engine | `a7363d0f415ba45ccd2fdaafd30617db3c79796c` |
| semsearch | `17b39b5a57d1e0e465232119374153c7f5b3c1fc` |

[`inventory.mjs`](inventory.mjs) reads each repo of a manifest at its pinned commit through git plumbing only (`ls-tree`, `cat-file --batch`, `log`, `show`), blanks comments and string/char literals, scans tracked `*.rs` files (joining continuation lines so multi-line chains count), and applies hand verdicts from json files passed with `--verdicts` ([`verdicts-public.json`](verdicts-public.json) holds the public repos' site and history verdicts). Reproduce:

```
bun inventory.mjs --manifest <repos.json> --out <dir> [--public-out <dir>] --verdicts <file>...
```

`bun inventory.mjs --rules` prints the match rules from the same array the scanner uses. The public output is [`inventory-public.md`](inventory-public.md).

**Match rules** (summary; the full text is in the inventory):

- `T-import` / `T-fq`: imports and fully-qualified uses of `std::sync::{Mutex,RwLock,Condvar,Once,LazyLock,PoisonError,TryLockError,guards}` and `std::cell::{LazyCell,RefCell}`, grouped, nested and aliased trees flattened.
- `L-call`: `.lock()`, `.read()`, `.write()`, `.try_*()`, `.wait*(..)` with zero or condvar arguments, not followed by `.await`, classified by the tail handler (unwrap, expect, `?`, `unwrap_or_else`, converted, scrutinee, none).
- S1: a lock call with `?`, or a match/if-let/while-let/let-else scrutinee whose body or else-branch locks the same receiver again.
- S2: unwrap/expect on a lock call; the surviving context is an async fn or block, a spawn argument, or a catch_unwind argument.
- S3: unwrap/expect inside test code on a receiver named by a `static` lock in the same repo.
- S4: `unwrap_or_else(.. into_inner ..)`, `PoisonError::into_inner`, `.into_inner()` in an Err arm, or `is_poisoned`; benign versus harmful is a hand verdict.
- S5: `.borrow()`/`.borrow_mut()` in a RefCell-importing file, and `catch_unwind(`; candidates only, never actionable.
- F facade callers, C converted handlers, N calls with no handler are counted but never actionable.
- Exclusions: vendored kit copies, vendor directories and frozen trees (only crucible-datapad had frozen Rust files, 7), named and counted per repo. A site is publishable only if its path survives the repo's publication projection.

Raw counts are syntax hits; actionable counts are the sites a hand read confirmed as S1 guard-bearing, S2 reached by unwinding in a shipped binary, S3, or S4-harmful.

**Precision:** a first scan overcounted (string arguments blanked so `.read("path")` looked like a zero-argument call, and common helper names matched unrelated functions as facade callers); a seeded sample of 36 non-actionable hits found 8 misclassified. Both causes were fixed and a second seeded sample of 36 found 0 misclassified. The second sample is the one behind the committed counts.

**Limits:**

- Shipped-profile detection reads the nearest workspace `Cargo.toml` `[profile.release]`; a profile set in a `.cargo/config.toml` or by a build script would be missed.
- Panic-surviving context is syntactic (async, spawn, catch_unwind), so a lock reached through a callee invoked from a spawned task is not tagged.
- S5 is reported as candidates only; the three hand reads below are not an exhaustive review.

## Findings per shape

Cells are raw/actionable at the pins, public repos, publishable paths. Per-repo rows are in the inventory.

| shape | raw/actionable (public total) | reproducer |
|---|---|---|
| S1 held guard | 0/0 | control fixture |
| S2 panic to outage | 295/0 | injected |
| S3 test cascade | 3/3 | in-situ path, injected failure and second test |
| S4 recovery every time | 41/0 | injected, benign |
| S5 non-poisoning candidates | 139/0 | hand-read, not reproduced |

Other counts (raw/actionable): C converted 42/0, F facade callers 154/0, N no handler 25/0.

### S1 held guard: 0/0, control fixture

No site. No scrutinee site relocks the same receiver, and no `?` on a lock result reaches a guard-holding error: every `x.lock()?` goes through a wrapper that maps the error with `map_err` at once. No `PoisonError` is stored in any type or `From` impl at the pins. `if let Ok(x) = m.lock() { .. }` with no else-relock is a swallow-on-poison (the update is silently skipped), tagged C, not S1.

Reproducer ([run.md](repro/s1-fixture/run.md)): **control fixture, not a fleet site**, plain `rustc`. Relocking a poisoned mutex from the failure branch while the `PoisonError` is alive deadlocks (killed by `timeout`) for `match` in editions 2021 and 2024, and for `if let .. else` in edition 2021 only. **Edition-2024 `if let` finding:** edition 2024 drops the `if let` scrutinee temporaries before the `else` block, so that form completes (exit 0, "no deadlock"); the `match` form deadlocks in every edition because the scrutinee lives across all arms. The public workspaces at the pins mix editions (6 manifests on 2021, 11 on 2024 in the four cloned workspaces), so the `if let` form would still matter in some crates if it existed. Mapping to the post: matches the S1 cases (rust-lang/rust#159930 and the cited `if let`/`else` relock fixes) in mechanism; the edition split is an observation of this fixture.

### S2 panic to outage: 295/0, injected

Shipped-code S2 candidates are rare. Those outside test code run under a release profile of `panic = "abort"` (a panic ends the process) or in a single-threaded compositor with no catch_unwind. 76 test-only candidates were rejected: the lock is a local per-test fixture, fresh per test and never shared, so a poison cannot cross tests. No actionable S2 site.

Reproducer ([run.md](repro/s2-crucible-vault/run.md)): **injected**, crucible-vault `crates/cv-testkit/src/http.rs:209,214,278` (the mock HTTP server). A forced panic while `serve_conn` holds `requests` makes every later connection thread panic on `expect("requests lock")` while the accept loop keeps running, and the test thread's `hits()` panics too. Not reachable in situ: the critical sections are single calls in a test-only mock. The crucible-dev-env compositor candidate was not used because a panic there ends the process. Mapping to the post: this is the S2 mechanism (RLS PR 492, Mozilla application-services #4661/#4658/PR 4663, Neon #2200: the process survives, every later access fails), but it does not match those cases in reachability, since the panic had to be injected and the code is a test mock.

### S3 test cascade: 3/3, in-situ path with injected failure

The one actionable site (three lines of one file): crucible-datapad `crates/feed/tests/e2e.rs:176`, `:594`, `:634`, a static `WRITES` mutex (declared at `:105`) locked with unwrap. A failing `assert_eq!` holds the temporary guard, so the panic poisons it. Only one test uses the static, so no cross-test cascade exists today.

Reproducer ([run.md](repro/s3-crucible-datapad/run.md)): in-situ code path with an **injected** failure (one expected value flipped) plus an **injected** second test. **Correction:** the inventory's first reading said the fake-server thread's later `lock().unwrap()` fails; in situ it does not, because the failing test stops sending requests and the fake daemon never reaches the poisoned lock again. The cascade appears only when a second test using `WRITES` is added: it passes alone and fails with `PoisonError` after the first fails. At the pin this is a latent hazard, not a live cascade. Mapping to the post: the S3 shape (cargo PR 12264, deno PR 6567, polars PR 26627, rustc #43155), reproduced only with the injected second user.

### S4 recovery every time: 41/0, injected, benign

All 41 public S4 sites were read and are benign: 36 closures are exactly `into_inner` or an Err arm that returns the guard, and 5 Err arms were hand-read and only return or overwrite through the recovered guard. No recovery repeats expensive or noisy work. Production lock sites are almost all poison-tolerant already.

Reproducer ([run.md](repro/s4-crucible-vault/run.md)): **injected**, crucible-vault `crates/cv/src/sync.rs:8,13,18`. After one panic, `is_poisoned()` stays true (nothing calls `clear_poison`) and the raw `lock()` returns `Err` on every access, so the `into_inner` branch runs every time; it only re-takes the guard and the data stays intact. Mapping to the post: **S4-benign**, the S4 shape (goose-in-a-pond `8c7e7fe`, librefang `5edca0b`, ox-embed-server #94) without its harm, since those re-ran expensive or noisy recovery work.

### S5 same invariant hole without poisoning: 139/0 candidates, hand-read, not reproduced

Candidates are never actionable (not lint targets). Three were hand-read; no hole found:

- crucible-dev-env `crates/crucible-login/src/worker/client.rs:88`: `catch_unwind` wraps the forked PAM worker's `worker_main` and the child then calls `_exit`; state a caught panic leaves behind dies with the child, and the parent shares no memory with it.
- crucible-vault `crates/editor/src/pdf/mod.rs:89`: `guarded` catches renderer panics, but the closure creates its `RenderCache` (`Rc<RefCell<..>>`) and parsed document inside itself and captures only immutable shared bytes, so unwinding drops all of it.
- crucible-vault `crates/views/src/db.rs:267`: `RefCell` caches whose entries are inserted in one `borrow_mut().insert` of a fully built `Arc` after the query succeeds; a panic or `?` mid-query returns before the insert, and `RefCell` borrows are released on unwind.

## Flake history

Commits whose messages match `poison|PoisonError|flak`, plus diffs matching `PoisonError|clear_poison|is_poisoned|into_inner recovery`, were mined. No commit subject names poisoning. Verdicts are the author's own reading; diff-only hits that introduce or port recovering-lock code are "not poison-caused", nix-flake and planning or documentation hits are "not poison-caused", and a flake recorded without root cause or diff is "insufficient evidence". The full table with one-line reasons is in the inventory.

| repo | poison-caused | not poison-caused | insufficient evidence |
|---|---|---|---|
| crucible-datapad | 0 | 8 | 1 |
| crucible-dev-env | 0 | 5 | 0 |
| crucible-term | 0 | 1 | 0 |
| crucible-tui | 0 | 2 | 1 |
| crucible-vault | 0 | 32 | 2 |
| inference-engine | 0 | 16 | 2 |
| semsearch | 0 | 0 | 0 |
| public total | 0 | 64 | 6 |

Every named test flake has a non-lock cause (port reuse, fixed sleeps, load timeouts, binary busy, model text). Three public commits introduce a poison-tolerant lock policy without describing an incident (insufficient evidence).

Aggregate for the study's private repos and unpublished paths of public repos (site counts only, raw/actionable): S1 0/0, S2 180/0, S3 0/0, S4 32/0, S5 22/0, C 52/0, F 40/0, N 26/0; type sites 155.

## Shim and ban design (not built)

This section is a design, not a result. No shim crate exists and nothing was adopted.

**Shim.** An owned non-poisoning shim, with no new dependency (no `parking_lot`), in a crate that builds on Rust 1.85:

- `Mutex`: `const new`, `lock`, `try_lock` returning `Option` for contention only, `get_mut`, `into_inner`, `Default`, `Debug`. `RwLock` has the same shape.
- `Condvar` over the shim guard: `wait`, `wait_while`, `wait_timeout`, `wait_timeout_while`, `notify_*`.
- `Lazy<T>`: `const fn new(fn() -> T)` over `OnceLock`, plus `force`; an initializer panic leaves it uninitialised and the next access retries (unlike `LazyLock`, which poisons for good).
- `Mutex`/`RwLock`/`Condvar` mirror the `std::sync::nonpoison` API, so a later swap to std is an import change for those types; `Lazy` and any adapters are separate.
- `lock()` ignores the poison flag, the pattern of [tokio's own adapter](https://github.com/tokio-rs/tokio/blob/master/tokio/src/loom/std/mutex.rs), which recovers the guard from the `PoisonError`.
- **Recovery invariant and fail-stop preservation:** where existing code turns poison into fail-stop behaviour (for example crucible-vault `crates/cv-protocol/src/client.rs:208-218`, mapping poison to `Disconnected` around a multi-write critical section), a migration must keep an explicit fail-stop or reset, or record why resuming is safe. A site is never silently changed from stop to continue.
- A `MakeWriter`-style adapter is needed for a dependency that takes `std::sync::Mutex`: the `tracing_subscriber` writer in crucible-dev-env `crates/crucible/src/greeter.rs:103-119`.

**Ban (clippy).** `disallowed-types`: `std::sync::Mutex`, `std::sync::RwLock`, `std::sync::Condvar` (its waits return `LockResult`), `std::sync::Once`, `std::sync::LazyLock`, `std::cell::LazyCell`; `disallowed-methods`: `std::sync::PoisonError::into_inner`. The only new allow for a poisoning entry would live inside the shim.

Not banned, because they never poison: `RefCell`, `OnceLock`, `OnceCell`, tokio locks, `mpsc`. `Once` and `LazyCell` are analogous poisoning primitives the post does not name; S5 is reported, not banned.

**Probe status.** On rustc/clippy 1.99.1, `disallowed-types` entries for `std::sync::Mutex`, `RwLock` and `LazyLock`, and the `disallowed-methods` entry for `PoisonError::into_inner`, flagged every use in a fixture crate. `Condvar`, `Once` and `LazyCell` entries were not probed.

**Limits.** `std::sync::nonpoison` is unstable (`E0554` on 1.99.1), so it cannot be the replacement yet. The 1.85 floor (the minimum Rust version of the fleet's shared lint kit) constrains the shim. S5 is not lintable: `RefCell` and early-return holes have no banned type to flag.

**Why not built:** the evidence threshold was at least one actionable site where a banned lock is reached by unwinding in a shipped binary or a test. It was met by exactly one site, the single-test static above. At the decision point that site was judged not worth a fleet-wide shim and ban, because it has one test user and cannot cascade today (the reproducer needs an injected second test), so the study was closed as negative and nothing was built or adopted.

## Adoption

None. No shim, ban or migration was applied in any public repo (crucible-datapad, crucible-dev-env, crucible-term, crucible-tui, crucible-vault, inference-engine, semsearch), because the study was closed as negative: the single actionable site, a one-test static that cannot cascade today, was judged not worth a fleet-wide shim and ban.

## Setup

- rustc and clippy 1.99.1 (cargo 1.99.1) for the reproducers; the 1.85 floor applies only to the unbuilt shim. Default features, test profile (unwinding) for fleet reproducers; the S1 fixture is a debug build.
- bun for `inventory.mjs` (no dependencies, no network).
- Reproducers need a scratch clone of the repo at its pinned commit, applying that folder's `change.diff` with `git apply`. The crucible-vault workspace (S2, S4) has path dependencies, so it also needs sibling scratch clones of crucible-tui and semsearch at their pins above. S1 needs plain `rustc` only, no Cargo.
- Commands run under `timeout` (5 s for the S1 deadlock cases, 60 s for S2 and S4, 120 s for S3); exit 124 means `timeout` killed a deadlock. Every command ran twice with the same outcome.
- No system packages beyond the Rust toolchain are needed for any reproducer. Per-reproducer details: [S1](repro/s1-fixture/run.md), [S2](repro/s2-crucible-vault/run.md), [S3](repro/s3-crucible-datapad/run.md), [S4](repro/s4-crucible-vault/run.md).

## Credits and links

- Armin Ronacher, [Abolish Lock Poisoning](https://lucumr.pocoo.org/2026/11/25/poisoning/) (2026-11-25), the source of the five shapes and the cited cases.
- Cases as cited in the post: [rust-lang/rust#159930](https://github.com/rust-lang/rust/issues/159930); [RLS PR 492](https://github.com/rust-lang/rls/pull/492); Mozilla application-services [#4661](https://github.com/mozilla/application-services/issues/4661), [#4658](https://github.com/mozilla/application-services/issues/4658), [PR 4663](https://github.com/mozilla/application-services/pull/4663); [Neon #2200](https://github.com/neondatabase/neon/issues/2200); [cargo PR 12264](https://github.com/rust-lang/cargo/pull/12264); [deno PR 6567](https://github.com/denoland/deno/pull/6567); [polars PR 26627](https://github.com/pola-rs/polars/pull/26627); [rustc #43155](https://github.com/rust-lang/rust/issues/43155#issuecomment-315535095); [ox-embed-server #152](https://github.com/anatolykoptev/ox-embed-server/issues/152) and [#94](https://github.com/anatolykoptev/ox-embed-server/issues/94); [cc-switch `43077f5`](https://github.com/farion1231/cc-switch/commit/43077f5539235f0255642ec9aab558d29f3f1b33); [PC-AI PR 273](https://github.com/David-Martel/PC-AI/pull/273/changes); [goose-in-a-pond `8c7e7fe`](https://github.com/jarida-io/goose-in-a-pond/commit/8c7e7fed06385d3dfd2958ba86ef0bb119d56688); [librefang `5edca0b`](https://github.com/librefang/librefang/commit/5edca0bfcf856324a6fc3701bf441d87ec7c9cca). The links are those the post itself gives.
- Rain (sunshowers), counter-post [In defense of lock poisoning in Rust](https://sunshowers.io/posts/on-poisoning/).
- Tokio's [`loom/std/mutex.rs`](https://github.com/tokio-rs/tokio/blob/master/tokio/src/loom/std/mutex.rs), an adapter for `std::Mutex` that removes the poisoning aspects from its API.
