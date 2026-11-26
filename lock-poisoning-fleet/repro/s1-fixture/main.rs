// S1 control fixture (not a fleet site): relocking a poisoned mutex while the
// PoisonError, which owns the guard, is still alive.
use std::sync::Mutex;

fn main() {
    let shape = std::env::args().nth(1).unwrap_or_default();
    let m = Mutex::new(0u32);
    std::thread::scope(|s| {
        let _ = s
            .spawn(|| {
                let _g = m.lock().unwrap();
                panic!("poison it");
            })
            .join();
    });
    eprintln!("poisoned={}; shape={shape}; relocking", m.is_poisoned());
    match shape.as_str() {
        "if-let" => {
            if let Ok(mut g) = m.lock() {
                *g += 1;
            } else {
                *m.lock().unwrap_or_else(|e| e.into_inner()) += 1;
            }
        }
        "match" => match m.lock() {
            Ok(mut g) => *g += 1,
            Err(_) => *m.lock().unwrap_or_else(|e| e.into_inner()) += 1,
        },
        _ => panic!("usage: s1 if-let|match"),
    }
    eprintln!("no deadlock");
}
