//! Local, disposable checkout. The provisioned catalog is read-only.
use cajas_sync::model::PriceState;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

type Reply = Result<Value, u16>;
const STORAGE: u16 = 503;

fn text(value: &Value) -> Option<&str> {
    value.as_str().filter(|value| !value.trim().is_empty())
}

fn catalog(dir: &Path) -> Result<(String, PriceState), u16> {
    let file = File::open(dir.join("catalog.json")).map_err(|err| match err.kind() {
        io::ErrorKind::NotFound => 404u16,
        _ => 422,
    })?;
    let payload: Value = serde_json::from_reader(file).map_err(|_| 422u16)?;
    let store = text(&payload["storeId"]).filter(|id| id.len() <= 80 &&
        id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')).ok_or(422u16)?;
    let mut state = PriceState::new();
    state.apply(&payload, store).map_err(|_| 422u16)?;
    let mut categories = HashSet::new();
    let mut products = HashSet::new();
    for category in state.categories() {
        if !text(&category["id"]).is_some_and(|id| categories.insert(id)) || text(&category["label"]).is_none() {
            return Err(422);
        }
        for product in category["products"].as_array().ok_or(422u16)? {
            if !text(&product["id"]).is_some_and(|id| id != "tar-10" && products.insert(id)) ||
                text(&product["name"]).is_none() || !product["pricePerUnit"].as_f64().is_some_and(|p| p >= 0.0) ||
                !matches!(product["unitType"].as_str(), Some("weight" | "unit")) {
                return Err(422);
            }
        }
    }
    if products.is_empty() { return Err(422); }
    Ok((store.into(), state))
}

fn read_ticket(file: File) -> Reply {
    serde_json::from_reader(file).map_err(|_| STORAGE)
}

fn history(dir: &Path) -> Reply {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(json!([])),
        Err(_) => return Err(STORAGE),
    };
    let mut tickets = Vec::new();
    for entry in entries {
        let path = entry.map_err(|_| STORAGE)?.path();
        if path.extension().is_some_and(|ext| ext == "json") {
            tickets.push(read_ticket(File::open(path).map_err(|_| STORAGE)?)?);
        }
    }
    tickets.sort_by_key(|ticket| std::cmp::Reverse(ticket["timestamp"].as_u64().unwrap_or(0)));
    Ok(json!(tickets))
}

fn committed(dir: &Path, ticket: Value, items: &Value, tender: Option<&str>) -> Reply {
    if &ticket["items"] != items || ticket["tender"].as_str() != tender { return Err(409); }
    // A retry also syncs the directory if the response or a preceding sync failed.
    File::open(dir).and_then(|file| file.sync_all()).map_err(|_| STORAGE)?;
    Ok(ticket)
}

fn close(root: &Path, dir: &Path, store: &str, state: &PriceState) -> Reply {
    let input: Value = serde_json::from_reader(io::stdin().lock()).map_err(|_| 400u16)?;
    if input["store"] != store { return Err(409); }
    let id = text(&input["id"]).filter(|id| id.len() == 36 && id.bytes().enumerate().all(|(i, b)|
        if matches!(i, 8 | 13 | 18 | 23) { b == b'-' } else { b.is_ascii_hexdigit() })).ok_or(400u16)?;
    let items = &input["items"];
    let tender = match input.get("tender") {
        None => None, // Only exact replays of pre-tender tickets may omit it.
        Some(value) => Some(value.as_str().filter(|t| matches!(*t, "cash" | "card")).ok_or(400u16)?),
    };
    let path = dir.join(format!("{id}.json"));
    match File::open(&path) {
        Ok(file) => return committed(dir, read_ticket(file)?, items, tender),
        Err(err) if err.kind() == io::ErrorKind::NotFound => (),
        Err(_) => return Err(STORAGE),
    }
    let tender = tender.ok_or(400u16)?;
    let mut total = 0.0;
    let mut seen = HashSet::new();
    let prices = state.prices();
    for item in items.as_array().filter(|items| !items.is_empty()).ok_or(400u16)? {
        let product_id = text(&item["productId"]).filter(|id| seen.insert(*id)).ok_or(400u16)?;
        let product = state.categories().iter().filter(|cat| cat["disabled"] != true)
            .flat_map(|cat| cat["products"].as_array().into_iter().flatten())
            .find(|product| product["id"] == product_id && product["disabled"] != true).ok_or(409u16)?;
        let price = prices[product_id];
        let quantity = item["quantity"].as_f64().filter(|q| *q > 0.0 &&
            (product["unitType"] != "unit" || q.fract() == 0.0)).ok_or(400u16)?;
        if item["pricePerUnit"].as_f64() != Some(price) || item["name"] != product["name"] ||
            item["unitType"] != product["unitType"] { return Err(409); }
        total += price * quantity;
    }
    if !total.is_finite() { return Err(400); }
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|_| STORAGE)?;
    let ticket = json!({"id": id, "timestamp": now.as_millis() as u64, "store": store,
        "type": "normal", "items": items, "total": total, "tender": tender});
    fs::create_dir_all(dir).and_then(|_| File::open(root)?.sync_all()).map_err(|_| STORAGE)?;
    let temp = dir.join(format!("{id}-{}-{}.tmp", std::process::id(), now.as_nanos()));
    let mut file = OpenOptions::new().write(true).create_new(true).open(&temp).map_err(|_| STORAGE)?;
    let result = (|| {
        file.write_all(ticket.to_string().as_bytes()).and_then(|_| file.sync_all()).map_err(|_| STORAGE)?;
        match fs::hard_link(&temp, &path) {
            Ok(()) => committed(dir, ticket, items, Some(tender)),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists =>
                committed(dir, read_ticket(File::open(path).map_err(|_| STORAGE)?)?, items, Some(tender)),
            Err(_) => Err(STORAGE),
        }
    })();
    let _ = fs::remove_file(temp);
    result
}

pub fn run(dir: &Path, command: &str) {
    let reply = catalog(dir).and_then(|(store, state)| {
        let scope = dir.join(&store);
        match command {
            "catalog" => Ok(json!({"store": store, "categories": state.categories()})),
            "history" => history(&scope),
            "close" => close(dir, &scope, &store, &state),
            _ => Err(400),
        }
    });
    match reply {
        Ok(data) => println!("{}", json!([200, data])),
        Err(status) => println!("{}", json!([status, null])),
    }
}
