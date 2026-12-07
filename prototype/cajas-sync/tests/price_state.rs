//! Comportamiento de `PriceState` verificando desde la interfaz pública del
//! crate: nada de mirar estructuras internas.

use cajas_sync::model::{Change, PriceState};
use serde_json::{json, Value};

fn catalog(bola_lomo: f64, nalga: f64) -> Value {
    json!([
        {
            "id": "vacuno",
            "label": "VACUNO",
            "products": [
                { "id": "bola-lomo", "name": "BOLA DE LOMO", "pricePerUnit": bola_lomo, "unitType": "weight" },
                { "id": "nalga", "name": "NALGA", "pricePerUnit": nalga, "unitType": "weight" }
            ]
        },
        {
            "id": "cerdo",
            "label": "CERDO",
            "products": [
                { "id": "bondiola", "name": "BONDIOLA", "pricePerUnit": 9000, "unitType": "weight" }
            ]
        }
    ])
}

fn seeded() -> PriceState {
    let mut state = PriceState::new();
    state
        .apply(&catalog(1250.75, 20800.0), "alemanes")
        .expect("seed");
    state
}

#[test]
fn fresh_state_has_no_defaults_to_confuse_with_real_prices() {
    let state = PriceState::new();
    assert!(state.is_empty());
    assert!(state.prices().is_empty());
    assert_eq!(state.price_of("bola-lomo"), None);
}

#[test]
fn live_event_updates_price_and_preserves_identities() {
    let mut state = seeded();
    let before_names = state.names();
    let before_categories = state.category_ids();

    let payload = json!({ "categories": catalog(4999.99, 20800.0), "storeId": "alemanes" });
    let change = state.apply(&payload, "alemanes").expect("apply");

    match change {
        Change::Applied { deltas } => {
            assert_eq!(
                deltas,
                vec![cajas_sync::model::PriceDelta {
                    product_id: "bola-lomo".to_string(),
                    from: Some(1250.75),
                    to: 4999.99
                }],
                "sólo el producto editado cambia"
            );
        }
        other => panic!("se esperaba Applied, llegó {other:?}"),
    }

    assert_eq!(state.price_of("bola-lomo"), Some(4999.99));
    assert_eq!(state.price_of("nalga"), Some(20800.0), "precio vecino intacto");
    assert_eq!(state.price_of("bondiola"), Some(9000.0), "otra categoría intacta");
    assert_eq!(state.names(), before_names, "ids y nombres preservados");
    assert_eq!(state.category_ids(), before_categories, "categorías preservadas");
}

#[test]
fn payload_for_another_store_is_ignored() {
    let mut state = seeded();
    let payload = json!({ "categories": catalog(1.0, 1.0), "storeId": "otro-local" });

    let change = state.apply(&payload, "alemanes").expect("apply");

    assert_eq!(
        change,
        Change::ForeignStore {
            store_id: Some("otro-local".to_string())
        }
    );
    assert_eq!(state.price_of("bola-lomo"), Some(1250.75), "estado intacto");
    assert_eq!(state.price_of("nalga"), Some(20800.0), "estado intacto");
}

#[test]
fn identical_payload_reports_no_deltas() {
    let mut state = seeded();
    let payload = json!({ "categories": catalog(1250.75, 20800.0), "storeId": "alemanes" });

    let change = state.apply(&payload, "alemanes").expect("apply");

    assert_eq!(change, Change::Applied { deltas: Vec::new() });
}

#[test]
fn reload_after_partition_picks_up_the_new_price() {
    let mut state = seeded();
    assert_eq!(state.price_of("bola-lomo"), Some(1250.75));

    // Lo que la caja B ve al reconectarse: un GET fresco del mismo local.
    let payload = catalog(4999.99, 20800.0);
    let change = state.apply(&payload, "alemanes").expect("apply");

    assert!(matches!(change, Change::Applied { ref deltas } if deltas.len() == 1));
    assert_eq!(state.price_of("bola-lomo"), Some(4999.99));
}
