# S1 held guard: control fixture

- **Label:** control fixture, not a fleet site. No public fleet site has this shape (inventory: no else-relock or match-arm relock at the pins), so S1 is **not reproduced at a site**.
- **Toolchain:** `rustc 1.99.1`, no Cargo, no dependencies, no features, debug build (unwinding). No system packages beyond the Rust toolchain.
- **Code:** `main.rs` here. A scoped thread panics while holding `m`, poisoning it; the main thread then relocks `m` from the failure branch of an `if let Ok(..) = m.lock()` or the `Err` arm of a `match m.lock()`.

## Command

```sh
out=<scratch dir>
for ed in 2021 2024; do rustc --edition $ed -o $out/s1-$ed main.rs; done
for ed in 2021 2024; do for sh in if-let match; do
  timeout 5 $out/s1-$ed $sh 2>$out/err; echo "edition $ed $sh: exit=$? last=\"$(tail -1 $out/err)\""
done; done
```

Exit 124 means `timeout` killed a deadlocked process.

## Observed (two runs, identical)

```
run 1 edition 2021 if-let: exit=124 last="poisoned=true; shape=if-let; relocking"
run 1 edition 2021 match: exit=124 last="poisoned=true; shape=match; relocking"
run 1 edition 2024 if-let: exit=0 last="no deadlock"
run 1 edition 2024 match: exit=124 last="poisoned=true; shape=match; relocking"
run 2 edition 2021 if-let: exit=124 last="poisoned=true; shape=if-let; relocking"
run 2 edition 2021 match: exit=124 last="poisoned=true; shape=match; relocking"
run 2 edition 2024 if-let: exit=0 last="no deadlock"
run 2 edition 2024 match: exit=124 last="poisoned=true; shape=match; relocking"
```

## Reading

The `PoisonError` owns the guard, so relocking while it is alive self-deadlocks. Edition 2024 drops `if let` scrutinee temporaries before the `else` block, which removes the `if let` form; the `match` form deadlocks in every edition because the scrutinee lives across all arms. Matches the blog's S1 cases (rust-lang/rust#159930 and the cited `if let`/`else` relock fixes) in mechanism; the edition split is an observation of this fixture. The public repos at the pins mix editions (6 manifests on 2021, 11 on 2024 in the four cloned workspaces), so the `if let` form would still matter in some crates if it existed.
