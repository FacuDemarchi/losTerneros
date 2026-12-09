//! Proceso de caja: mantiene el catálogo de precios de un local y lo reporta
//! como líneas JSON por stdout (una por evento observado).
//!
//! Uso: `caja --name A --base http://127.0.0.1:PORT --store alemanes`
//!
//! Comandos por stdin (para que el experimento pueda cortar y reanudar el enlace
//! sin reiniciar el proceso): `partition`, `reconnect`, `resync`, `quit`.
//! `--pilot-catalog` habilita la consulta local de sólo lectura `catalog <id>`.
//! `caja --local DIR catalog|history|close` no inicia ningún enlace de red.

#[path = "../local.rs"]
mod local;

use cajas_sync::http::{self, Endpoint};
use cajas_sync::model::{Change, PriceState};
use cajas_sync::socket::LiveLink;
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

#[derive(Default)]
struct Catalog {
    state: PriceState,
    revision: u64,
    live: Option<Session>,
}

struct Session {
    id: u64,
    reconcile: bool,
    opening: bool,
    confirmed: bool,
    last_poll: Instant,
    fenced: bool,
    // Retain only the latest candidate while socket/GET ordering is ambiguous.
    pending: Option<Value>,
}

type Shared = (Mutex<Catalog>, Condvar);

struct Args {
    name: String,
    base: String,
    store: String,
    /// Control negativo del experimento: caja que sólo sabe pedir el catálogo
    /// por `GET`, sin enlace vivo. Sirve para probar que la aserción "recibió el
    /// precio en vivo" no pasa por casualidad.
    no_live: bool,
    pilot_catalog: bool,
}

fn parse_args() -> Result<Args, String> {
    let mut name = None;
    let mut base = None;
    let mut store = None;
    let mut iter = std::env::args().skip(1);
    let mut no_live = false;
    let mut pilot_catalog = false;
    while let Some(flag) = iter.next() {
        if flag == "--no-live" {
            no_live = true;
            continue;
        }
        if flag == "--pilot-catalog" {
            pilot_catalog = true;
            continue;
        }
        let value = iter
            .next()
            .ok_or_else(|| format!("falta el valor de {flag}"))?;
        match flag.as_str() {
            "--name" => name = Some(value),
            "--base" => base = Some(value),
            "--store" => store = Some(value),
            other => return Err(format!("argumento desconocido: {other}")),
        }
    }
    Ok(Args {
        name: name.ok_or("falta --name")?,
        base: base.ok_or("falta --base")?,
        store: store.ok_or("falta --store")?,
        no_live,
        pilot_catalog,
    })
}

static OUTPUT: OnceLock<mpsc::Sender<Option<Value>>> = OnceLock::new();

fn emit(line: Value) {
    let _ = OUTPUT.get().unwrap().send(Some(line));
}

fn report(name: &str, event: &str, store: &str, source: &str, state: &PriceState, change: &Change) -> Value {
    let (changed, foreign_store) = match change {
        Change::Applied { deltas } => (
            Value::Array(
                deltas
                    .iter()
                    .map(|d| {
                        json!({
                            "productId": d.product_id,
                            "from": d.from,
                            "to": d.to,
                        })
                    })
                    .collect(),
            ),
            Value::Null,
        ),
        Change::ForeignStore { store_id } => (json!([]), json!(store_id)),
    };

    json!({
        "caja": name,
        "event": event,
        "pid": std::process::id(),
        "store": store,
        "source": source,
        "prices": state.prices(),
        "names": state.names(),
        "categoryIds": state.category_ids(),
        "changed": changed,
        "foreignStore": foreign_store,
    })
}

fn fetch_categories(endpoint: &Endpoint, store: &str) -> Result<Value, String> {
    let target = format!("/api/config?storeId={store}");
    let response = http::request_until(endpoint, "GET", &target, None, Duration::from_secs(5), &|| true)?;
    if response.status != 200 {
        return Err(format!("GET {target} -> HTTP {}", response.status));
    }
    serde_json::from_str(&response.body).map_err(|e| format!("config json: {e}"))
}

/// Descarga el catálogo del local y lo aplica al estado de la caja.
fn sync_from_get(
    endpoint: &Endpoint,
    store: &str,
    state: &mut PriceState,
) -> Result<Change, String> {
    let payload = fetch_categories(endpoint, store)?;
    state.apply(&payload, store)
}

fn resync_error(name: &str, err: &str) {
    emit(json!({ "caja": name, "event": "error", "stage": "resync", "detail": err }));
}

fn publish_get(
    name: &str, store: &str, current: &mut Catalog, revision: u64, payload: &Value,
) -> Result<bool, String> {
    let mut candidate = current.state.clone();
    let change = candidate.apply(payload, store)?;
    if candidate.categories() != current.state.categories() {
        if current.revision != revision {
            return Ok(false);
        }
        current.state = candidate;
        if let Some(live) = &mut current.live {
            // This snapshot jumped ahead of the socket's known position.
            live.fenced = true;
        }
    }
    if let Some(live) = &mut current.live {
        live.confirmed = matches!(&change, Change::Applied { .. });
    }
    current.revision += 1;
    emit(report(name, "resync", store, "GET /api/config", &current.state, &change));
    Ok(true)
}

fn publish_live(name: &str, store: &str, current: &mut Catalog, payload: Value, verified: bool) {
    let mut candidate = current.state.clone();
    match candidate.apply(&payload, store) {
        Ok(change) => {
            if matches!(&change, Change::Applied { .. }) {
                let live = current.live.as_mut().unwrap();
                let same_store = payload.get("storeId").and_then(Value::as_str) == Some(store);
                let changed = candidate.categories() != current.state.categories();
                if !verified && (!same_store || (live.fenced && changed)) {
                    live.pending = Some(payload);
                    return;
                }
                // A corroborated unscoped packet is not a same-store checkpoint.
                live.fenced = !same_store && (live.fenced || changed);
                live.pending = None;
                current.state = candidate;
                current.revision += 1;
            }
            emit(report(name, "live", store, "socket config_updated", &current.state, &change));
        }
        Err(err) => emit(json!({ "caja": name, "event": "error", "stage": "live_apply", "detail": err })),
    }
}

/// One worker for live reconciliation and ambiguous packets. The polling
/// thread never waits for it or makes its own catalog requests.
fn reconcile_live(name: &str, store: &str, endpoint: &Endpoint, shared: &Shared) {
    loop {
        let (id, revision, verify) = {
            let mut current = shared.1.wait_while(shared.0.lock().unwrap(), |current| {
                !current.live.as_ref().is_some_and(|live| live.reconcile || live.pending.is_some())
            }).unwrap();
            let revision = current.revision;
            let live = current.live.as_mut().unwrap();
            (live.id, revision, if live.reconcile { None } else { live.pending.take() })
        };
        let result = fetch_categories(endpoint, store);
        let mut current = shared.0.lock().unwrap();
        if !current.live.as_ref().is_some_and(|live| live.id == id) {
            continue;
        }

        let mut retry = false;
        match (verify, result) {
            (Some(packet), Ok(payload)) => {
                let mut authority = PriceState::new();
                let confirmed = matches!(authority.apply(&payload, store), Ok(Change::Applied { .. }))
                    && packet.get("categories").unwrap_or(&packet).as_array()
                        .is_some_and(|categories| categories == authority.categories());
                let live = current.live.as_ref().unwrap();
                if confirmed && current.revision == revision && live.pending.is_none() {
                    publish_live(name, store, &mut current, packet, true);
                }
            }
            (None, Ok(payload)) => {
                match publish_get(name, store, &mut current, revision, &payload) {
                    Ok(applied) => retry = !applied,
                    Err(err) => resync_error(name, &err),
                }
                current.live.as_mut().unwrap().reconcile = retry;
            }
            (packet, Err(err)) => {
                resync_error(name, &err);
                if current.revision == revision {
                    let live = current.live.as_mut().unwrap();
                    if live.pending.is_none() {
                        live.pending = packet;
                    }
                }
                retry = true;
            }
        }
        let live = current.live.as_mut().unwrap();
        if live.opening {
            live.opening = false;
            shared.1.notify_all();
        }
        drop(current);
        if retry {
            thread::sleep(Duration::from_millis(250));
        }
    }
}

fn reconcile_command(
    name: &str, store: &str, endpoint: &Endpoint, shared: &Shared,
    superseded: impl Fn() -> bool, retry: bool,
) {
    loop {
        let revision = shared.0.lock().unwrap().revision;
        if superseded() {
            return;
        }
        let result = fetch_categories(endpoint, store);
        let mut current = shared.0.lock().unwrap();
        if superseded() {
            return;
        }
        match result {
            Ok(payload) => match publish_get(name, store, &mut current, revision, &payload) {
                Ok(true) => return,
                Ok(false) if retry => {}
                Ok(false) => {
                    resync_error(name, "reconciliación concurrente durante el GET; respuesta no aplicada");
                    return;
                }
                Err(err) => {
                    resync_error(name, &err);
                    return;
                }
            },
            Err(err) => resync_error(name, &err),
        }
        drop(current);
        if !retry {
            return;
        }
        thread::sleep(Duration::from_millis(250));
    }
}

fn main() {
    let mut invocation = std::env::args_os().skip(1);
    if invocation.next().is_some_and(|flag| flag == "--local") {
        if let (Some(dir), Some(command), None) = (invocation.next(), invocation.next(), invocation.next()) {
            if let Some(command @ ("catalog" | "history" | "close")) = command.to_str() {
                return local::run(std::path::Path::new(&dir), command);
            }
        }
        eprintln!("Uso: caja --local DIR catalog|history|close");
        std::process::exit(2);
    }
    let (tx, rx) = mpsc::channel();
    OUTPUT.set(tx).unwrap();
    let writer = thread::spawn(move || {
        while let Ok(Some(line)) = rx.recv() {
            println!("{line}");
            let _ = io::stdout().flush();
        }
    });
    let args = match parse_args() {
        Ok(args) => args,
        Err(err) => {
            eprintln!("caja: {err}");
            std::process::exit(2);
        }
    };

    let endpoint = match Endpoint::parse(&args.base) {
        Ok(endpoint) => endpoint,
        Err(err) => {
            eprintln!("caja: {err}");
            std::process::exit(2);
        }
    };

    if args.pilot_catalog && !endpoint.base().starts_with("http://127.0.0.1:") {
        eprintln!("caja: el catálogo piloto requiere 127.0.0.1");
        std::process::exit(2);
    }

    let mut state = PriceState::new();
    let partitioned = Arc::new(AtomicBool::new(false));
    let epoch = Arc::new(AtomicU64::new(0));

    emit(json!({
        "caja": args.name,
        "event": "started",
        "pid": std::process::id(),
        "store": args.store,
        "base": endpoint.base(),
    }));

    match sync_from_get(&endpoint, &args.store, &mut state) {
        Ok(change) => emit(report(&args.name, "snapshot", &args.store, "GET /api/config", &state, &change)),
        Err(err) => emit(json!({ "caja": args.name, "event": "error", "stage": "initial_snapshot", "detail": err })),
    }

    let state = Arc::new((Mutex::new(Catalog { state, ..Catalog::default() }), Condvar::new()));
    if args.no_live {
        emit(json!({ "caja": args.name, "event": "live_disabled", "pid": std::process::id() }));
    } else {
        let name = args.name.clone();
        let store = args.store.clone();
        let endpoint = endpoint.clone();
        let partitioned = Arc::clone(&partitioned);
        let epoch = Arc::clone(&epoch);
        let state = state.clone();
        let (sync_name, sync_store, sync_endpoint, sync_state) =
            (name.clone(), store.clone(), endpoint.clone(), state.clone());
        thread::spawn(move || reconcile_live(&sync_name, &sync_store, &sync_endpoint, &sync_state));
        thread::spawn(move || {
            run_live_link(name, store, endpoint, partitioned, epoch, state);
        });
    }

    let stdin = io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        match line.trim() {
            "partition" => {
                let mut current = state.0.lock().unwrap();
                partitioned.store(true, Ordering::SeqCst);
                epoch.fetch_add(1, Ordering::SeqCst);
                current.live = None;
                emit(json!({ "caja": args.name, "event": "partitioned", "pid": std::process::id() }));
            }
            "reconnect" => {
                let mut current = state.0.lock().unwrap();
                partitioned.store(false, Ordering::SeqCst);
                let seen_epoch = epoch.fetch_add(1, Ordering::SeqCst) + 1;
                current.live = None;
                emit(json!({ "caja": args.name, "event": "reconnecting", "pid": std::process::id() }));
                drop(current);
                let (name, store, endpoint, state, epoch) =
                    (args.name.clone(), args.store.clone(), endpoint.clone(), state.clone(), epoch.clone());
                thread::spawn(move || {
                    reconcile_command(&name, &store, &endpoint, &state, || {
                        epoch.load(Ordering::SeqCst) != seen_epoch
                    }, true);
                });
            }
            "resync" => {
                // Resolve one attempt before consuming quit/EOF or closing stdout.
                reconcile_command(&args.name, &args.store, &endpoint, &state, || false, false);
            }
            "quit" => break,
            "" => {}
            command if args.pilot_catalog && command.starts_with("catalog ") => {
                let Ok(request_id) = command[8..].parse::<u64>() else {
                    emit(json!({ "caja": args.name, "event": "unknown_command", "detail": command }));
                    continue;
                };
                let current = state.0.lock().unwrap();
                // A snapshot from a prior session is not confirmation. Bound
                // silence by Engine.IO's default ping interval + timeout.
                let ready = current.live.as_ref().is_some_and(|live| {
                    live.confirmed && !live.reconcile && live.last_poll.elapsed() < Duration::from_secs(45)
                });
                emit(json!({
                    "caja": args.name, "event": "pilot_catalog", "pid": std::process::id(),
                    "store": args.store, "requestId": request_id,
                    "categories": ready.then(|| current.state.categories()),
                }));
            }
            other => emit(json!({ "caja": args.name, "event": "unknown_command", "detail": other })),
        }
    }
    {
        let mut current = state.0.lock().unwrap();
        partitioned.store(true, Ordering::SeqCst);
        epoch.fetch_add(1, Ordering::SeqCst);
        current.live = None;
    }
    let _ = OUTPUT.get().unwrap().send(None);
    let _ = writer.join();
}

/// Reconcilia al abrir el enlace y sólo publica mientras su época siga vigente.
fn run_live_link(
    name: String,
    store: String,
    endpoint: Endpoint,
    partitioned: Arc<AtomicBool>,
    epoch: Arc<AtomicU64>,
    state: Arc<Shared>,
) {
    let mut was_connected = false;
    let mut session_id = 0;

    loop {
        let seen_epoch = epoch.load(Ordering::SeqCst);
        let abort_on_partition = || epoch.load(Ordering::SeqCst) != seen_epoch;
        if partitioned.load(Ordering::SeqCst) {
            thread::sleep(Duration::from_millis(100));
            was_connected = false;
            continue;
        }

        let at_open = state.0.lock().unwrap().revision;
        let mut link = LiveLink::new(endpoint.clone());
        let connection = link.connect(Duration::from_secs(5));
        let mut current = state.0.lock().unwrap();
        if abort_on_partition() {
            continue;
        }
        match connection {
            Ok(()) => {
                session_id += 1;
                current.live = Some(Session {
                    id: session_id,
                    reconcile: true,
                    opening: true,
                    confirmed: false,
                    last_poll: Instant::now(),
                    fenced: current.revision != at_open,
                    pending: None,
                });
                emit(json!({
                    "caja": name,
                    "event": "live_connected",
                    "pid": std::process::id(),
                    "afterReconnect": was_connected,
                }));
                state.1.notify_one();
            }
            Err(err) => {
                emit(json!({ "caja": name, "event": "live_error", "stage": "connect", "detail": err }));
                drop(current);
                thread::sleep(Duration::from_millis(250));
                continue;
            }
        }

        // Give the first snapshot a bounded head start before reading the
        // opening backlog. Once polling begins, only a committed snapshot can
        // fence packets; neither this wait nor a retry holds an event.
        let (current, _) = state.1.wait_timeout_while(current, Duration::from_millis(100), |current| {
            !abort_on_partition() && current.live.as_ref().is_some_and(|live| live.opening)
        }).unwrap();
        drop(current);
        was_connected = true;

        while !partitioned.load(Ordering::SeqCst) && !abort_on_partition() {
            let polled_at = state.0.lock().unwrap().revision;
            let result = link.poll_events(Duration::from_millis(1000), &abort_on_partition);
            let mut current = state.0.lock().unwrap();
            if abort_on_partition() {
                break;
            }
            match result {
                Ok(events) => {
                    current.live.as_mut().unwrap().last_poll = Instant::now();
                    if events.is_empty() && current.revision == polled_at {
                        // Drain the transport fence for future packets only. A
                        // queued candidate still needs its own verification.
                        current.live.as_mut().unwrap().fenced = false;
                    }
                    for event in events.into_iter().filter(|event| event.name == "config_updated") {
                        publish_live(&name, &store, &mut current, event.data, false);
                    }
                    if current.live.as_ref().unwrap().pending.is_some() {
                        state.1.notify_one();
                    }
                }
                Err(err) => {
                    current.live = None;
                    emit(json!({ "caja": name, "event": "link_down", "detail": err }));
                    break;
                }
            }
        }
    }
}
