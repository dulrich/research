// inventory.mjs - lock-poisoning site inventory and history miner for a manifest of Rust repos at pinned commits.
// usage: bun inventory.mjs --manifest <repos.json> --out <dir> [--public-out <dir>] [--verdicts <file>]...
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { handleBuildFlags } from "../scripts/lib/build-id.mjs";

const HELP = `usage: inventory.mjs --manifest <repos.json> --out <dir> [--public-out <dir>] [--verdicts <file>]...
       inventory.mjs --rules          print the match rules (markdown)
       inventory.mjs --help | --build | --version

Reads each repo of the manifest ({"repos":[{name,path,commit,public,frozen?}]}) at its pinned commit through
git plumbing only (ls-tree, cat-file, log), scans tracked *.rs files for lock-poisoning sites (shapes S1-S5),
applies hand verdicts from the --verdicts files (json arrays, see notes), mines history, and writes
<out>/inventory.json and <out>/inventory.md (all repos) and <public-out>/inventory-public.md (public repos,
publishable paths only, plus an aggregate line for the rest). No target repo is modified.
Exit status 2: usage error.
`;
const argv = process.argv.slice(2);
if (argv.includes("--help")) { process.stdout.write(HELP); process.exit(0); }
const rc = handleBuildFlags(argv, { path: import.meta.filename, name: "inventory" });
if (rc !== null) process.exit(rc);

// ---------------------------------------------------------------- match rules (executable; --rules prints them)
export const RULES = [
  { id: "T-import", what: "use-tree path resolving to std::sync::{Mutex,RwLock,Condvar,Once,LazyLock,PoisonError,TryLockError,MutexGuard,RwLockReadGuard,RwLockWriteGuard} or std::cell::{LazyCell,RefCell} (grouped, nested and aliased trees flattened); `use std::sync;` / `use std::sync::*` count as module imports" },
  { id: "T-fq", what: "fully-qualified use of the same names outside a use item: `std::sync::X`, `core::...`, or `sync::X` in a file that imports the `sync` module" },
  { id: "L-call", what: "`.lock()`, `.read()`, `.write()`, `.try_lock()`, `.try_read()`, `.try_write()`, `.wait*(..)` with zero or condvar arguments, not followed by `.await`; the handler is the tail after the call (whitespace and line breaks joined): unwrap | expect | `?` | unwrap_or_else | ok/map_err/map/is_ok/is_err (converted) | match / if-let / while-let / let-else scrutinee | none (ignored, non-poisoning lock or guard returned)" },
  { id: "S1", what: "L-call with `?` (guard-bearing candidate until the conversion is read); or an L-call as the scrutinee of match / if let / while let / let-else whose body or else-branch locks the same receiver again (relock)" },
  { id: "S2", what: "L-call with unwrap/expect (panics on poison); surviving context = inside an `async fn` or `async {}` block, a `spawn`/`spawn_blocking`/thread-spawn argument, or a catch_unwind argument" },
  { id: "S3", what: "L-call with unwrap/expect inside test code (a #[test]/#[tokio::test] fn, a #[cfg(test)] module, or a tests/ file) on a receiver named by a `static` item of a lock type in the same repo" },
  { id: "S4", what: "recovery: `unwrap_or_else(.. into_inner ..)`, `PoisonError::into_inner`, `.into_inner()` inside an Err(..)/poison arm, `is_poisoned`; benign (branch only re-takes the guard) vs harmful (branch repeats work) is a hand verdict" },
  { id: "S5", what: "`.borrow()`/`.borrow_mut()` on a RefCell-importing file and `catch_unwind(`: candidates only, never actionable (not lint targets)" },
  { id: "F", what: "facade caller: a call to a function whose body holds an S2/S4 site and whose return type names a guard" },
  { id: "X", what: "exclusions: vendored kit copies (a crates/fleetkit/ or crates/memstat/ directory, counted once at the canonical fleetkit/ and memstat/ trees), vendor/ dirs, frozen trees (the `spikes` directory under a repo's reference tree, and manifest `frozen` entries); strip rules of a public repo's publication manifest decide publishability" },
];
if (argv.includes("--rules")) {
  process.stdout.write(RULES.map((r) => `- \`${r.id}\` ${r.what}`).join("\n") + "\n");
  process.exit(0);
}
const opt = (name) => { const out = []; for (let i = 0; i < argv.length; i++) if (argv[i] === name) out.push(argv[++i]); return out; };
const [manifestPath] = opt("--manifest"); const [outDir] = opt("--out"); const [pubDir] = opt("--public-out"); const verdictFiles = opt("--verdicts");
if (!manifestPath || !outDir) { process.stderr.write(`inventory.mjs: --manifest and --out are required\n${HELP}`); process.exit(2); }

// ---------------------------------------------------------------- git plumbing
const git = (path, args, input) => {
  const r = spawnSync("git", ["-C", path, ...args], { input, maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${path}: ${r.stderr}`);
  return r.stdout;
};
const gitText = (p, a, i) => git(p, a, i).toString("utf8");
function catFiles(repo, paths) {
  const input = paths.map((p) => `${repo.commit}:${p}\n`).join("");
  const buf = git(repo.path, ["cat-file", "--batch"], input);
  const out = new Map(); let pos = 0;
  for (const p of paths) {
    const nl = buf.indexOf(10, pos); const head = buf.subarray(pos, nl).toString();
    const m = /^\S+ \S+ (\d+)$/.exec(head);
    if (!m) { out.set(p, null); pos = nl + 1; continue; }
    const size = Number(m[1]); out.set(p, buf.subarray(nl + 1, nl + 1 + size)); pos = nl + 1 + size + 1;
  }
  return out;
}

// ---------------------------------------------------------------- lexer: blank comments and literals
export function blank(src) {
  const n = src.length; const o = src.split(""); let i = 0;
  const wipe = (a, b) => { for (let k = a; k < b; k++) if (o[k] !== "\n") o[k] = " "; };
  while (i < n) {
    const c = src[i], d = src[i + 1];
    if (c === "/" && d === "/") { let j = src.indexOf("\n", i); if (j < 0) j = n; wipe(i, j); i = j; continue; }
    if (c === "/" && d === "*") { let depth = 1, j = i + 2; while (j < n && depth) { if (src[j] === "/" && src[j + 1] === "*") { depth++; j += 2; } else if (src[j] === "*" && src[j + 1] === "/") { depth--; j += 2; } else j++; } wipe(i, j); i = j; continue; }
    if ((c === "r" || (c === "b" && d === "r")) && /^b?r#*"/.test(src.slice(i, i + 12)) && !/\w/.test(src[i - 1] ?? " ")) {
      const m = /^b?r(#*)"/.exec(src.slice(i, i + 12)); const close = '"' + m[1]; const j = src.indexOf(close, i + m[0].length);
      const e = j < 0 ? n : j + close.length; wipe(i, e); i = e; continue;
    }
    if (c === '"' || (c === "b" && d === '"' && !/\w/.test(src[i - 1] ?? " "))) {
      let j = i + (c === "b" ? 2 : 1); while (j < n && src[j] !== '"') j += src[j] === "\\" ? 2 : 1; wipe(i, j + 1); i = j + 1; continue;
    }
    if (c === "'") {
      const m = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^\\'\n])'/.exec(src.slice(i, i + 14));
      if (m) { wipe(i, i + m[0].length); i += m[0].length; continue; }
    }
    i++;
  }
  return o.join("");
}
const lineStarts = (s) => { const a = [0]; for (let i = 0; i < s.length; i++) if (s[i] === "\n") a.push(i + 1); return a; };
const lineOf = (ls, off) => { let lo = 0, hi = ls.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (ls[mid] <= off) lo = mid; else hi = mid - 1; } return lo + 1; };
function matchClose(s, open, a, b) { // index of the bracket closing the one at `open`, or -1
  let d = 0; for (let i = open; i < s.length; i++) { if (s[i] === a) d++; else if (s[i] === b && --d === 0) return i; } return -1;
}

// ---------------------------------------------------------------- use-tree flattening
function flattenUse(tree) {
  const out = [];
  const walk = (prefix, t) => {
    t = t.trim(); if (!t) return;
    const brace = t.indexOf("{");
    if (brace >= 0) {
      const end = matchClose(t, brace, "{", "}"); const head = t.slice(0, brace).replace(/::\s*$/, "").trim();
      const inner = t.slice(brace + 1, end); const parts = []; let d = 0, cur = "";
      for (const ch of inner) { if (ch === "{") d++; if (ch === "}") d--; if (ch === "," && d === 0) { parts.push(cur); cur = ""; } else cur += ch; }
      parts.push(cur);
      for (const p of parts) walk(head ? (prefix ? `${prefix}::${head}` : head) : prefix, p);
      return;
    }
    const m = /^(.*?)(?:\s+as\s+(\w+))?$/s.exec(t);
    const path = [prefix, m[1].trim()].filter(Boolean).join("::").replace(/\s+/g, "");
    out.push({ path, alias: m[2] || null });
  };
  walk("", tree); return out;
}
const SYNC_NAMES = ["Mutex", "RwLock", "Condvar", "Once", "LazyLock", "PoisonError", "TryLockError", "MutexGuard", "RwLockReadGuard", "RwLockWriteGuard"];
const CELL_NAMES = ["LazyCell", "RefCell"];
const LOCK_TYPES = new Set(["Mutex", "RwLock", "Condvar", "Once", "LazyLock", "LazyCell"]);
const stdPathName = (p) => {
  const m = /^(?:::)?(?:std|core|alloc)::(sync|cell)::(\w+|\*)$/.exec(p);
  if (!m) return null;
  if (m[1] === "sync" && SYNC_NAMES.includes(m[2])) return m[2];
  if (m[1] === "cell" && CELL_NAMES.includes(m[2])) return m[2];
  return null;
};

// ---------------------------------------------------------------- per-file scan
const HANDLER = [
  [/^\s*\.\s*unwrap\s*\(\s*\)/, "unwrap"], [/^\s*\.\s*expect\s*\(/, "expect"], [/^\s*\?/, "?"],
  [/^\s*\.\s*unwrap_or_else\s*\(/, "unwrap_or_else"], [/^\s*\.\s*unwrap_or_default\s*\(/, "convert"],
  [/^\s*\.\s*(ok|map_err|map|is_ok|is_err|unwrap_or)\s*\(/, "convert"],
];
const LOCKCALL = /\.\s*(lock|read|write|try_lock|try_read|try_write|wait|wait_while|wait_timeout|wait_timeout_while)\s*\(/g;

function scanFile(src, info) {
  const text = blank(src); const ls = lineStarts(text); const orig = src.split("\n");
  const sites = []; const add = (off, rule, shape, extra = {}) => {
    const line = lineOf(ls, off); sites.push({ line, rule, shape, snippet: (orig[line - 1] ?? "").trim().slice(0, 160), ...extra, off });
  };
  // fns
  const fns = []; const fnRe = /\bfn\s+(\w+)/g; let m;
  while ((m = fnRe.exec(text))) {
    let i = m.index + m[0].length, depth = 0, body = -1, sigEnd = -1;
    for (; i < text.length; i++) { const c = text[i]; if ("([<".includes(c) && c !== "<") depth++; else if (")]".includes(c)) depth--; else if (c === "{" && depth <= 0) { body = i; break; } else if (c === ";" && depth <= 0) { sigEnd = i; break; } }
    if (body < 0) continue;
    const end = matchClose(text, body, "{", "}"); if (end < 0) continue;
    const pre = text.slice(Math.max(0, m.index - 300), m.index); const cut = Math.max(pre.lastIndexOf(";"), pre.lastIndexOf("}"), pre.lastIndexOf("{"));
    const quals = pre.slice(cut + 1);
    const sig = text.slice(m.index, body); const ret = /->\s*([^{]*?)(?:\bwhere\b|$)/s.exec(sig)?.[1]?.trim() ?? "";
    fns.push({ name: m[1], start: m.index, body, end, async: /\basync\b/.test(quals), test: /#\[\s*(?:[\w:]*::)?test\b/.test(quals), ret });
  }
  const mods = []; const modRe = /\bmod\s+\w+\s*\{/g;
  while ((m = modRe.exec(text))) { const b = m.index + m[0].length - 1; const pre = text.slice(Math.max(0, m.index - 200), m.index); const cut = Math.max(pre.lastIndexOf(";"), pre.lastIndexOf("}"), pre.lastIndexOf("{")); mods.push({ start: b, end: matchClose(text, b, "{", "}"), cfgTest: /cfg\s*\(\s*(?:all\s*\(\s*)?test\b/.test(pre.slice(cut + 1)) }); }
  const cfgTestR = []; { const re = /#\[\s*cfg\s*\(\s*test\s*\)\s*\]\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?(?:async\s+)?(?:impl|fn|mod|struct|enum|trait)\b[^{;]*\{/g; while ((m = re.exec(text))) { const b = m.index + m[0].length - 1; cfgTestR.push([b, matchClose(text, b, "{", "}")]); } }
  const ranges = (re, open = "(", close = ")") => { const r = []; let mm; while ((mm = re.exec(text))) { const b = text.indexOf(open, mm.index + mm[0].length - 1); const e = matchClose(text, b, open, close); if (e > 0) r.push([b, e]); } return r; };
  const spawnR = ranges(/\b(?:spawn_blocking|spawn_local|spawn|spawn_scoped)\s*\(/g);
  const catchR = ranges(/\bcatch_unwind\s*\(/g);
  const asyncR = []; { const re = /\basync\s+(?:move\s+)?\{/g; while ((m = re.exec(text))) { const b = m.index + m[0].length - 1; asyncR.push([b, matchClose(text, b, "{", "}")]); } }
  const inR = (rs, off) => rs.some(([a, b]) => off >= a && off <= b);
  const fnAt = (off) => { let best = null; for (const f of fns) if (off > f.body && off < f.end && (!best || f.body > best.body)) best = f; return best; };
  const ctxAt = (off) => {
    const f = fnAt(off);
    const test = info.isTestFile || cfgTestR.some(([a, b]) => off > a && off < b) || mods.some((md) => md.cfgTest && off > md.start && off < md.end) || !!(f && f.test);
    return { fn: f?.name ?? null, fnRet: f?.ret ?? "", async: !!(f?.async) || inR(asyncR, off), spawn: inR(spawnR, off), catch: inR(catchR, off), test };
  };
  // use items
  const imports = new Map(); // local name -> std name
  let moduleSync = false, usesStdLock = false; const useSpans = [];
  const useRe = /\buse\s+([^;]*);/g;
  while ((m = useRe.exec(text))) {
    useSpans.push([m.index, m.index + m[0].length]);
    for (const { path, alias } of flattenUse(m[1])) {
      if (/^(?:::)?(?:std|core)::sync$/.test(path) || /^(?:::)?(?:std|core)::sync::\*$/.test(path)) { moduleSync = true; add(m.index, "T-import", "T", { name: "sync-module" }); continue; }
      const n = stdPathName(path);
      if (n) { imports.set(alias ?? n, n); if (LOCK_TYPES.has(n) || n === "PoisonError") usesStdLock = true; add(m.index, "T-import", "T", { name: n }); }
    }
  }
  const inUse = (off) => useSpans.some(([a, b]) => off >= a && off < b);
  const fqRe = new RegExp(`(?<![\\w:])(?:(?:::)?(?:std|core)::)?(sync|cell)::(${[...SYNC_NAMES, ...CELL_NAMES].join("|")})\\b`, "g");
  while ((m = fqRe.exec(text))) {
    if (inUse(m.index)) continue; const full = /(?:std|core)::$/.test(text.slice(Math.max(0, m.index - 6), m.index)) || m[0].startsWith("std") || m[0].startsWith("core") || m[0].startsWith("::");
    if (!full && !moduleSync) continue;
    add(m.index, "T-fq", "T", { name: m[2] }); if (LOCK_TYPES.has(m[2]) || m[2] === "PoisonError") usesStdLock = true;
  }
  const hasRefCell = [...imports.values()].includes("RefCell") || /\bRefCell\b/.test(text);
  const staticNames = []; { const re = /\bstatic\s+(?:mut\s+)?(\w+)\s*:\s*([^=;]*)/g; while ((m = re.exec(text))) if (/\b(Mutex|RwLock|LazyLock|Condvar|Once)\b/.test(m[2])) staticNames.push(m[1]); }
  // lock calls
  LOCKCALL.lastIndex = 0;
  while ((m = LOCKCALL.exec(text))) {
    const method = m[1]; const open = m.index + m[0].length - 1; const close = matchClose(text, open, "(", ")"); if (close < 0) continue;
    const args = src.slice(open + 1, close).trim();
    if ((method === "read" || method === "write") && args !== "") continue;
    if ((method === "lock" || method === "try_lock" || method === "try_read" || method === "try_write") && args !== "") continue;
    if (/^wait/.test(method) && (args === "" || ![...imports.values()].includes("Condvar") && !/Condvar/.test(text))) continue;
    const tail = text.slice(close + 1, close + 1 + 160);
    if (/^\s*\.\s*await\b/.test(tail)) continue;
    let handler = "none"; for (const [re, h] of HANDLER) if (re.test(tail)) { handler = h; break; }
    let recv = ""; { let j = m.index; let d = 0; while (j > 0) { const c = text[j - 1]; if (c === ")" || c === "]") d++; else if (c === "(" || c === "[") { if (d === 0) break; d--; } else if (d > 0) { /* inside brackets */ } else if (/\s/.test(c)) { const coll = text.slice(j, m.index).trimStart(); if (coll === "" || coll.startsWith(".")) { j--; continue; } break; } else if (!/[\w.:]/.test(c)) break; j--; } recv = text.slice(j, m.index).replace(/\s+/g, "").replace(/^[&*]+/, ""); }
    const recvName = (recv.match(/(\w+)(?:\(\))?$/) || [])[1] ?? "";
    const stmtStart = Math.max(text.lastIndexOf(";", m.index), text.lastIndexOf("{", m.index), text.lastIndexOf("}", m.index)) + 1;
    const head = text.slice(stmtStart, m.index); const afterTail = text.slice(close + 1).replace(/^\s+/, "");
    const scrut = /\b(match|if\s+let|while\s+let)\b/.test(head) && afterTail.startsWith("{") ? head.match(/\b(match|if\s+let|while\s+let)\b/)[1].replace(/\s+/g, " ") : (/\blet\b[^=]*=/.test(head) && /^else\s*\{/.test(afterTail) ? "let-else" : null);
    const ctx = ctxAt(m.index);
    const lockish = usesStdLock || handler !== "none" || scrut;
    if (!lockish) continue;
    if ((handler === "?" || handler === "convert") && !usesStdLock) continue;
    if (handler === "none" && !scrut && !usesStdLock) continue;
    if (handler === "none" && !scrut && /^try_/.test(method) === false && method !== "lock" && method !== "read" && method !== "write") continue;
    const base = { method, handler, recv, recvName, ctx, scrut, usesStdLock };
    let shape, sub = null;
    if (scrut) {
      shape = "S1"; sub = "scrutinee";
      const bi = text.indexOf("{", close); const be = matchClose(text, bi, "{", "}");
      let endAll = be; const el = /^\s*else\s*(?:\{|if\b)/.exec(text.slice(be + 1)); if (el) { const eb = text.indexOf("{", be + 1); const ee = matchClose(text, eb, "{", "}"); if (ee > 0) endAll = ee; }
      const body = text.slice(bi, endAll + 1); const re2 = new RegExp(`${recv.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\.\\s*(?:lock|read|write)\\s*\\(`);
      base.relock = recv !== "" && re2.test(body);
      base.isRecover = /into_inner|poisoned|PoisonError/.test(body);
      if (base.isRecover) { shape = "S4"; sub = "scrutinee-recover"; } else if (!base.relock) { shape = "C"; sub = "scrutinee-swallow"; } else sub = "scrutinee-relock";
    } else if (handler === "?") {
      if (fns.some((f) => f.name === method)) { shape = "F"; sub = "facade-caller-question"; } else { shape = "S1"; sub = "question"; }
    }
    else if (handler === "unwrap" || handler === "expect") {
      shape = "S2"; sub = "panic";
      if (ctx.test && recvName && staticNames.includes(recvName)) { shape = "S3"; sub = "test-static"; }
    } else if (handler === "unwrap_or_else") {
      const arg = text.slice(close + 1, close + 400); const am = /^\s*\.\s*unwrap_or_else\s*\(/.exec(arg); const ao = close + 1 + am[0].length - 1; const ae = matchClose(text, ao, "(", ")");
      const a = text.slice(ao + 1, ae); shape = /into_inner|PoisonError/.test(a) ? "S4" : "C"; sub = shape === "S4" ? "unwrap_or_else" : "unwrap_or_else-other";
      base.closure = a.replace(/\s+/g, " ").slice(0, 100);
    } else if (handler === "convert") { shape = "C"; sub = "converted"; }
    else shape = "N"; // no handler: guard flows on or non-poisoning lock
    sites.push({ ...base, line: lineOf(ls, m.index), rule: "L-call", shape, sub, snippet: (orig[lineOf(ls, m.index) - 1] ?? "").trim().slice(0, 160), off: m.index });
  }
  // stand-alone S4 markers
  for (const re of [/\bPoisonError\s*::\s*into_inner\b/g, /\bclear_poison\s*\(/g, /\bis_poisoned\s*\(/g, /\bPoisonError\b[^;]{0,60}\binto_inner\s*\(/g]) {
    while ((m = re.exec(text))) { if (inUse(m.index)) continue; if (sites.some((s) => s.rule === "L-call" && s.shape === "S4" && Math.abs(s.line - lineOf(ls, m.index)) <= 3)) continue; add(m.index, "S4-marker", "S4", { sub: /clear_poison/.test(m[0]) ? "clear_poison" : /is_poisoned/.test(m[0]) ? "is_poisoned" : "into_inner", ctx: ctxAt(m.index) }); }
  }
  const eIn = /\binto_inner\s*\(\s*\)/g; while ((m = eIn.exec(text))) { const l = lineOf(ls, m.index); const ln = (orig[l - 1] ?? ""); const win = text.slice(Math.max(0, m.index - 200), m.index); if (/\b(Err|poison\w*|e|err)\b\s*(?:\(|\|)/.test(win.slice(-80)) && /PoisonError|poison|Err\s*\(/.test(win) && !sites.some((s) => (s.shape === "S4") && Math.abs(s.line - l) <= 3)) add(m.index, "S4-marker", "S4", { sub: "into_inner-in-err-arm", ctx: ctxAt(m.index) }); }
  // S5
  const cu = /\bcatch_unwind\s*\(/g; while ((m = cu.exec(text))) add(m.index, "S5-catch", "S5", { sub: "catch_unwind", ctx: ctxAt(m.index) });
  if (hasRefCell) { const bor = /\.\s*borrow(_mut)?\s*\(\s*\)/g; while ((m = bor.exec(text))) add(m.index, "S5-refcell", "S5", { sub: m[1] ? "borrow_mut" : "borrow", ctx: ctxAt(m.index) }); }
  sites.sort((a, b) => a.off - b.off); for (const s of sites) delete s.off;
  // fn table for facade detection
  return { sites, fns: fns.map((f) => ({ name: f.name, ret: f.ret, line: lineOf(ls, f.start), start: f.start, end: f.end, async: f.async })), text, ls, staticNames };
}

// ---------------------------------------------------------------- repo scan
function profileOf(files, path) { // nearest ancestor Cargo.toml declaring [workspace]
  const parts = path.split("/"); parts.pop();
  while (true) {
    const cand = parts.length ? parts.join("/") + "/Cargo.toml" : "Cargo.toml";
    const t = files.get(cand); if (t && /^\s*\[workspace\b/m.test(t)) return { root: cand, ...panicOf(t) };
    if (!parts.length) break; parts.pop();
  }
  const own = (() => { const p2 = path.split("/"); p2.pop(); while (p2.length >= 0) { const c = p2.length ? p2.join("/") + "/Cargo.toml" : "Cargo.toml"; if (files.has(c)) return c; if (!p2.length) return null; p2.pop(); } })();
  return own ? { root: own, ...panicOf(files.get(own)) } : { root: null, release: "unwind (default)", dev: "unwind (default)" };
}
function panicOf(t) {
  const sec = (name) => { const m = new RegExp(`^\\[profile\\.${name}\\]([\\s\\S]*?)(?=^\\[|$(?![\\s\\S]))`, "m").exec(t); const p = m && /^\s*panic\s*=\s*"(\w+)"/m.exec(m[1]); return p ? p[1] : "unwind (default)"; };
  return { release: sec("release"), dev: sec("dev") };
}
const crateDir = (p) => p.split(/\/(?:src|tests|benches|examples)\//)[0];
function crateKind(path) {
  if (/(^|\/)tests\//.test(path) || /(^|\/)benches\//.test(path)) return "test";
  if (/(^|\/)examples\//.test(path)) return "example";
  if (/(^|\/)build\.rs$/.test(path)) return "build";
  if (/(^|\/)src\/main\.rs$/.test(path) || /(^|\/)src\/bin\//.test(path)) return "bin";
  return "lib";
}
const stripMatcher = (pub, always) => {
  const rules = [...(pub.strip ?? [])];
  return (p) => /^(plans|references|runs|reviews)\//.test(p) || /(^|\/)(AGENTS|CLAUDE)\.md$/.test(p) || rules.some((r) => (r.endsWith("/") ? p.startsWith(r) : r.includes("*") ? new RegExp("^" + r.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*") + "$").test(p) : p === r));
};

function scanRepo(repo) {
  const all = gitText(repo.path, ["ls-tree", "-r", "--name-only", repo.commit]).split("\n").filter(Boolean);
  const rsAll = all.filter((p) => p.endsWith(".rs"));
  const frozen = [["references", "spikes"].join("/") + "/", ...(repo.frozen ?? [])];
  const excl = { vendored_kit: [], vendor_dir: [], frozen: [] }; const keep = [];
  for (const p of rsAll) {
    if (/(^|\/)crates\/(fleetkit|memstat)\//.test(p)) excl.vendored_kit.push(p);
    else if (/(^|\/)vendor\//.test(p)) excl.vendor_dir.push(p);
    else if (frozen.some((f) => p.startsWith(f) || p.includes("/" + f))) excl.frozen.push(p);
    else keep.push(p);
  }
  const tomlPaths = all.filter((p) => /(^|\/)Cargo\.toml$/.test(p));
  const tomls = new Map([...catFiles(repo, tomlPaths)].map(([k, v]) => [k, v ? v.toString("utf8") : ""]));
  const blobs = catFiles(repo, keep);
  let pub = {}; if (repo.public) { try { pub = JSON.parse(gitText(repo.path, ["show", `${repo.commit}:.${"publication"}.json`])); } catch { pub = {}; } }
  const stripped = repo.public ? stripMatcher(pub) : () => false;
  const testOnly = new Set(); // files declared `#[cfg(test)] mod x;` and their module subtree dirs
  const testDirs = [];
  for (const p of keep) {
    const buf = blobs.get(p); if (!buf || buf.includes(0)) continue;
    const t = buf.toString("utf8"); if (!/cfg\s*\(\s*test\s*\)/.test(t)) continue;
    const dir = p.split("/").slice(0, -1).join("/"); const stem = p.split("/").pop().replace(/\.rs$/, "");
    const base = ["mod", "lib", "main"].includes(stem) ? dir : (dir ? dir + "/" : "") + stem;
    for (const m of blank(t).matchAll(/#\[\s*cfg\s*\(\s*test\s*\)\s*\]\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*;/g)) { const b = (base ? base + "/" : "") + m[1]; testOnly.add(b + ".rs"); testOnly.add(b + "/mod.rs"); testDirs.push(b + "/"); }
  }
  const unreadable = []; const sites = []; const fnsByFile = new Map(); const staticsRepo = new Set(); const scans = new Map();
  for (const p of keep) {
    const buf = blobs.get(p);
    let src = null; if (buf && !buf.includes(0)) { try { src = new TextDecoder("utf-8", { fatal: true }).decode(buf); } catch { src = null; } }
    if (src === null) { unreadable.push(p); continue; }
    const kind = crateKind(p); const prof = profileOf(tomls, p);
    const sc = scanFile(src, { isTestFile: kind === "test" || testOnly.has(p) || testDirs.some((d) => p.startsWith(d)) || /(^|\/)([\w]*_tests?|tests|testkit|[\w]*test_support|test_upstream)\.rs$/.test(p) || /(^|\/)[\w-]*testkit[\w-]*\//.test(p) });
    scans.set(p, { sc, kind, prof }); sc.staticNames.forEach((n) => staticsRepo.add(n));
  }
  // second pass: S3 for statics declared in other files of the repo; facade callers
  const guardFns = new Map(); // helper name -> {path,line}
  for (const [p, { sc, kind, prof }] of scans) {
    for (const s of sc.sites) {
      if (s.rule === "L-call" && s.shape === "S2" && s.ctx.test && staticsRepo.has(s.recvName)) { s.shape = "S3"; s.sub = "test-static"; }
      sites.push({ repo: repo.name, path: p, crate: kind, panic: prof.release, devPanic: prof.dev, publishable: repo.public ? !stripped(p) : false, ...s });
    }
    for (const f of sc.fns) if (/Guard\b|LockResult|PoisonError/.test(f.ret) && sc.sites.some((s) => s.rule === "L-call" && (s.shape === "S4" || s.shape === "S2") && s.ctx.fn === f.name)) guardFns.set(f.name, { path: p, line: f.line });
  }
  if (guardFns.size) {
    const re = new RegExp(`\\b(${[...guardFns.keys()].map((n) => n.replace(/\W/g, "")).join("|")})\\s*\\(`, "g");
    for (const [p, { sc, kind, prof }] of scans) {
      let m; re.lastIndex = 0;
      while ((m = re.exec(sc.text))) {
        const prev = sc.text.slice(Math.max(0, m.index - 6), m.index); if (/fn\s*$/.test(prev) || /\.\s*$/.test(prev) || /(fs|io|std|mem)::$/.test(prev)) continue;
        if (crateDir(p) !== crateDir(guardFns.get(m[1]).path)) continue;
        if (p !== guardFns.get(m[1]).path) {
          if (sc.fns.some((f) => f.name === m[1])) continue; // the caller file defines its own helper of that name
          const nm = m[1]; if (!new RegExp(`\\buse\\b[^;]*\\b${nm}\\b|\\w::${nm}\\s*\\(`).test(sc.text)) continue;
        }
        const line = lineOf(sc.ls, m.index); const h = guardFns.get(m[1]); if (h.path === p && h.line === line) continue;
        sites.push({ repo: repo.name, path: p, crate: kind, panic: prof.release, devPanic: prof.dev, publishable: repo.public ? !stripped(p) : false, line, rule: "F", shape: "F", sub: "facade-caller", helper: m[1], snippet: sc.text.split("\n")[line - 1].trim().slice(0, 160), ctx: {} });
      }
    }
  }
  const exclCounts = Object.fromEntries(Object.entries(excl).map(([k, v]) => [k, v.length]));
  return { repo, rsTotal: rsAll.length, scanned: keep.length - unreadable.length, excluded: exclCounts, unreadable, sites, strippedScanned: repo.public ? keep.filter(stripped).length : 0 };
}

// ---------------------------------------------------------------- verdicts
const verdicts = []; for (const f of verdictFiles) { if (!existsSync(f)) throw new Error(`verdicts file missing: ${f}`); const j = JSON.parse(readFileSync(f, "utf8")); verdicts.push(...(j.sites ?? []).map((v) => ({ ...v, _kind: "site" })), ...(j.history ?? []).map((v) => ({ ...v, _kind: "history" })), ...(j.precision ?? []).map((v) => ({ ...v, _kind: "precision" }))); }
const siteVerdicts = verdicts.filter((v) => v._kind === "site");
function verdictFor(s) { // most specific: exact line, then path+recv, then path+shape, then path
  let best = null, bs = -1;
  for (const v of siteVerdicts) {
    if (v.repo !== s.repo || v.path !== s.path) continue;
    let score = 0;
    if (v.line !== undefined && v.line !== "*") { if (v.line !== s.line) continue; score += 8; }
    if (v.shape && v.shape !== s.shape) continue; if (v.shape) score += 2;
    if (v.recv) { if (v.recv !== s.recvName) continue; score += 4; }
    if (v.fn) { if (v.fn !== s.ctx?.fn) continue; score += 3; }
    if (score > bs) { best = v; bs = score; }
  }
  return best;
}
const CAND = (s) => s.shape === "S1" || (s.shape === "S2" && (s.ctx.async || s.ctx.spawn || s.ctx.catch)) || s.shape === "S3" || s.shape === "S4";
function applyVerdict(s) {
  s.candidate = CAND(s) && s.rule !== "F";
  const v = verdictFor(s);
  if (v) { s.verdict = v.verdict; s.verdictShape = v.finalShape ?? s.shape; s.sub2 = v.sub ?? null; s.reason = v.reason; s.actionable = v.verdict === "confirmed" && !!v.actionable; if (v.survivesPanic !== undefined) s.survives = v.survivesPanic; }
  else { s.verdict = s.candidate ? "unread" : "n/a"; s.actionable = false; }
}

// ---------------------------------------------------------------- history
function mineHistory(repo) {
  const grepOut = gitText(repo.path, ["log", repo.commit, "-i", "-E", "--grep=poison|PoisonError|flak", "--format=%h%x1f%as%x1f%s"]).split("\n").filter(Boolean);
  const diffOut = gitText(repo.path, ["log", repo.commit, "-G(PoisonError|clear_poison|is_poisoned|unwrap_or_else\\(.*into_inner|\\.lock\\(\\)\\.into_inner)", "--format=%h%x1f%as%x1f%s", "--", "*.rs"]).split("\n").filter(Boolean);
  const map = new Map();
  for (const [src, list] of [["message", grepOut], ["diff", diffOut]]) for (const l of list) { const [h, d, s] = l.split("\x1f"); const e = map.get(h) ?? { hash: h, date: d, subject: s, via: [] }; e.via.push(src); map.set(h, e); }
  const hits = [...map.values()];
  for (const h of hits) { // diff signal: poison/lock tokens in the diff
    const d = gitText(repo.path, ["show", h.hash, "--format=", "-U0", "--", "*.rs"]);
    h.diffTouches = { poison: /PoisonError|clear_poison|is_poisoned|poison/i.test(d), lock: /\.(lock|read|write)\(\)\s*\.(unwrap|expect)|Mutex|RwLock|LazyLock/.test(d), intoInner: /into_inner/.test(d) };
  }
  return hits;
}

// ---------------------------------------------------------------- run
const manifest = JSON.parse(readFileSync(manifestPath, "utf8")).repos;
const results = manifest.map((r) => ({ ...scanRepo(r), history: mineHistory(r) }));
for (const r of results) { for (const s of r.sites) applyVerdict(s); }
const histVerdicts = new Map(verdicts.filter((v) => v._kind === "history").map((v) => [`${v.repo}:${v.hash}`, v]));
for (const r of results) for (const h of r.history) { const v = histVerdicts.get(`${r.repo.name}:${h.hash}`); h.verdict = v?.verdict ?? "unread"; h.reason = v?.reason ?? ""; h.public = r.repo.public; }
function mulberry(a) { return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const pool = results.flatMap((r) => r.sites.filter((x) => !x.actionable && x.rule !== "T-import" && x.rule !== "T-fq").map((x) => ({ repo: x.repo, path: x.path, line: x.line, auto: `${x.shape}/${x.sub ?? ""}`, snippet: x.snippet })));
const rnd = mulberry(20261126); const sample = []; const poolCopy = [...pool];
while (sample.length < 36 && poolCopy.length) sample.push(poolCopy.splice(Math.floor(rnd() * poolCopy.length), 1)[0]);
sample.sort((a, b) => (a.repo + a.path).localeCompare(b.repo + b.path) || a.line - b.line);
const pv = verdicts.filter((v) => v._kind === "precision");
const precision = sample.map((x) => { const v = pv.find((q) => q.repo === x.repo && q.path === x.path && q.line === x.line); return { ...x, checked: !!v, misclassified: v ? !!v.misclassified : false, note: v?.note ?? "" }; });

// ---------------------------------------------------------------- report
const SHAPES = ["S1", "S2", "S3", "S4", "S5", "C", "F", "N"];
const emptyCounts = () => Object.fromEntries(SHAPES.map((s) => [s, { raw: 0, actionable: 0 }]));
function tally(sites) { const c = emptyCounts(); for (const s of sites) { if (s.rule === "T-import" || s.rule === "T-fq") continue; const k = c[s.shape]; if (!k) continue; k.raw++; if (s.actionable) k.actionable++; } return c; }
const typeCount = (sites) => sites.filter((s) => s.rule === "T-import" || s.rule === "T-fq").length;
const row = (c) => SHAPES.map((s) => `${c[s].raw}/${c[s].actionable}`).join(" | ");
const hdr = `| ${SHAPES.join(" | ")} |`; const sep = `|${SHAPES.map(() => "---").join("|")}|`;
const sumCounts = (list) => { const t = emptyCounts(); for (const c of list) for (const s of SHAPES) { t[s].raw += c[s].raw; t[s].actionable += c[s].actionable; } return t; };
const ruleText = RULES.map((r) => `- \`${r.id}\` ${r.what}`).join("\n");
const siteLine = (s) => `| ${s.repo}:${s.path}:${s.line} | ${s.shape}${s.sub ? "/" + s.sub : ""} | ${s.crate}, ${s.panic} | ${["async", "spawn", "catch", "test"].filter((k) => s.ctx?.[k]).join("+") || "-"} | ${s.verdict} | ${(s.reason ?? "").replace(/\|/g, "/")} | \`${s.snippet.replace(/\|/g, "\\|").replace(/`/g, "'")}\` |`;

mkdirSync(outDir, { recursive: true });
const jsonOut = results.map((r) => ({ repo: r.repo.name, commit: r.repo.commit, public: r.repo.public, rsTotal: r.rsTotal, scanned: r.scanned, excluded: r.excluded, unreadable: r.unreadable, strippedScanned: r.strippedScanned, counts: tally(r.sites), typeSites: typeCount(r.sites), sites: r.sites, history: r.history }));
writeFileSync(join(outDir, "inventory.json"), JSON.stringify({ rules: RULES, repos: jsonOut, precision }, null, 1) + "\n");

let md = `# lock-poisoning inventory (private, all repos)\n\nCells are raw/actionable per shape. Shapes: S1 held guard, S2 panic-to-outage, S3 test cascade, S4 recovery, S5 candidates, C converted handler, F facade caller, N no handler.\n\n## Match rules\n\n${ruleText}\n\n## Per-repo counts\n\n| repo | rs files | scanned | excluded (kit/vendor/frozen) | unreadable | type sites | ${SHAPES.join(" | ")} |\n|---|---|---|---|---|---|${SHAPES.map(() => "---").join("|")}|\n`;
for (const r of jsonOut) md += `| ${r.repo} | ${r.rsTotal} | ${r.scanned} | ${r.excluded.vendored_kit}/${r.excluded.vendor_dir}/${r.excluded.frozen} | ${r.unreadable.length} | ${r.typeSites} | ${row(r.counts)} |\n`;
md += `| total | | | | | | ${row(sumCounts(jsonOut.map((r) => r.counts)))} |\n\n## Candidate sites (S1, S2 in surviving context, S3, S4)\n\n| site | shape | crate, release panic | ctx | verdict | reason | code |\n|---|---|---|---|---|---|---|\n`;
for (const r of results) for (const s of r.sites) if (s.candidate) md += siteLine(s) + "\n";
md += `\n## History hits\n\n| repo | commit | date | via | diff touches | verdict | reason |\n|---|---|---|---|---|---|---|\n`;
for (const r of results) for (const h of r.history) md += `| ${r.repo.name} | ${h.hash} | ${h.date} | ${h.via.join("+")} | ${Object.entries(h.diffTouches).filter(([, v]) => v).map(([k]) => k).join(",") || "-"} | ${h.verdict} | ${h.reason.replace(/\|/g, "/")} ${h.public ? "" : `(subject: ${h.subject.replace(/\|/g, "/")})`} |\n`;
md += `\n## Precision sample\n\n${precision.filter((p) => p.checked).length}/${precision.length} sampled non-actionable hits hand-checked; misclassified: ${precision.filter((p) => p.misclassified).length}\n\n| site | auto shape | correct | note |\n|---|---|---|---|\n` + precision.map((p) => `| ${p.repo}:${p.path}:${p.line} | ${p.auto} | ${!p.checked ? "UNCHECKED" : p.misclassified ? "NO" : "yes"} | ${p.note ?? ""} |`).join("\n") + "\n";
writeFileSync(join(outDir, "inventory.md"), md);

if (pubDir) {
  mkdirSync(pubDir, { recursive: true });
  const pubRepos = results.filter((r) => r.repo.public); const privSites = [];
  let p = `# Lock-poisoning site inventory (public repos)\n\nGenerated by \`inventory.mjs\`. Cells are raw/actionable counts per shape for tracked Rust files that survive the repo's publication projection, excluding vendored kit copies, vendor directories and frozen trees. Shapes: S1 held guard, S2 panic-to-outage, S3 test cascade, S4 recovery without clear, S5 non-poisoning candidates (never actionable), C converted handler, F facade caller, N lock call with no poison handler.\n\n## Match rules\n\n${ruleText}\n\n## Pins\n\n| repo | commit |\n|---|---|\n`;
  for (const r of pubRepos) p += `| ${r.repo.name} | ${r.repo.commit.slice(0, 12)} |\n`;
  p += `\n## Per-repo counts (publishable paths)\n\n| repo | rs files | scanned | excluded kit/vendor/frozen | unreadable | type sites | ${SHAPES.join(" | ")} |\n|---|---|---|---|---|---|${SHAPES.map(() => "---").join("|")}|\n`;
  const pubC = [];
  for (const r of pubRepos) { const ps = r.sites.filter((s) => s.publishable); privSites.push(...r.sites.filter((s) => !s.publishable)); const c = tally(ps); pubC.push(c); p += `| ${r.repo.name} | ${r.rsTotal} | ${r.scanned} | ${r.excluded.vendored_kit}/${r.excluded.vendor_dir}/${r.excluded.frozen} | ${r.unreadable.length} | ${typeCount(ps)} | ${row(c)} |\n`; }
  p += `| total | | | | | | ${row(sumCounts(pubC))} |\n`;
  for (const r of results) if (!r.repo.public) privSites.push(...r.sites);
  const pc = tally(privSites); const privRepos = results.filter((r) => !r.repo.public).length;
  p += `\nAggregate for the fleet's private repos (${privRepos} repos) and unpublished paths of public repos, raw/actionable: ${SHAPES.map((s) => `${s} ${pc[s].raw}/${pc[s].actionable}`).join(", ")}; type sites ${typeCount(privSites)}.\n`;
  p += `\n## Actionable sites (hand-confirmed)\n\n| site | shape | crate, release panic | ctx | reason |\n|---|---|---|---|---|\n`;
  for (const r of pubRepos) for (const s of r.sites) if (s.publishable && s.actionable) p += `| ${s.repo}:${s.path}:${s.line} | ${s.shape}${s.sub ? "/" + s.sub : ""} | ${s.crate}, ${s.panic} | ${["async", "spawn", "catch", "test"].filter((k) => s.ctx?.[k]).join("+") || "-"} | ${(s.reason ?? "").replace(/\|/g, "/")} |\n`;
  p += `\n## Hand-read non-actionable candidates (rejected or benign)\n\n| shape | rejected or non-actionable candidate sites | reason categories |\n|---|---|---|\n`;
  for (const sh of ["S1", "S2", "S3", "S4"]) { const l = pubRepos.flatMap((r) => r.sites.filter((s) => s.publishable && s.candidate && s.shape === sh && !s.actionable)); const reasons = {}; for (const s of l) reasons[s.reason ?? s.verdict] = (reasons[s.reason ?? s.verdict] ?? 0) + 1; p += `| ${sh} | ${l.length} | ${Object.entries(reasons).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => `${v}x ${k.replace(/\|/g, "/")}`).join("; ")} |\n`; }
  p += `\n## History (public repos)\n\nVerdicts: poison-caused, not poison-caused, insufficient evidence. Descriptions are the author's own one-line reading of the commit.\n\n| repo | commit | date | verdict | reason |\n|---|---|---|---|---|\n`;
  for (const r of pubRepos) for (const h of r.history) p += `| ${r.repo.name} | ${h.hash} | ${h.date} | ${h.verdict} | ${h.reason.replace(/\|/g, "/")} |\n`;
    p += `\n## Precision\n\nSeeded random sample of non-actionable syntax hits across all repos: ${precision.length} drawn, ${precision.filter((x) => x.checked).length} hand-checked; misclassified: ${precision.filter((x) => x.misclassified).length}.\n`;
  writeFileSync(join(pubDir, "inventory-public.md"), p);
}
