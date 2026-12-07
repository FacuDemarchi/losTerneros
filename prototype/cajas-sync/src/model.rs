//! Estado de precios de una caja.
//!
//! La caja no inventa datos: parte de lo que devuelve `GET /api/config` y aplica
//! lo que llega por el evento `config_updated` del socket. El estado es el
//! catálogo completo (categorías -> productos) tal como lo publica el backend,
//! de modo que identidades (`id`, `name`, orden) se conservan entre
//! actualizaciones y sólo cambian los valores que el backend cambió.

use serde_json::Value;
use std::collections::BTreeMap;

/// Diferencia de precio observada al aplicar una actualización.
#[derive(Debug, Clone, PartialEq)]
pub struct PriceDelta {
    pub product_id: String,
    pub from: Option<f64>,
    pub to: f64,
}

/// Resultado de aplicar un payload del backend.
#[derive(Debug, Clone, PartialEq)]
pub enum Change {
    /// Se aplicó el catálogo; `deltas` está vacío si nada cambió.
    Applied { deltas: Vec<PriceDelta> },
    /// El payload pertenece a otro local y se descarta sin tocar el estado.
    ForeignStore { store_id: Option<String> },
}

/// Catálogo de precios que la caja mantiene en memoria.
#[derive(Debug, Clone, Default)]
pub struct PriceState {
    categories: Vec<Value>,
}

impl PriceState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_empty(&self) -> bool {
        self.categories.is_empty()
    }

    pub fn categories(&self) -> &[Value] {
        &self.categories
    }

    /// `product id -> precio` del catálogo vigente. Vacío antes de la primera carga:
    /// así un test no puede confundir un precio por defecto con un precio recibido.
    pub fn prices(&self) -> BTreeMap<String, f64> {
        let mut out = BTreeMap::new();
        for category in &self.categories {
            if let Some(products) = category.get("products").and_then(Value::as_array) {
                for product in products {
                    if let (Some(id), Some(price)) = (
                        product.get("id").and_then(Value::as_str),
                        product.get("pricePerUnit").and_then(Value::as_f64),
                    ) {
                        out.insert(id.to_string(), price);
                    }
                }
            }
        }
        out
    }

    /// `product id -> nombre`: la identidad del producto no debe cambiar con el precio.
    pub fn names(&self) -> BTreeMap<String, String> {
        let mut out = BTreeMap::new();
        for category in &self.categories {
            if let Some(products) = category.get("products").and_then(Value::as_array) {
                for product in products {
                    if let (Some(id), Some(name)) = (
                        product.get("id").and_then(Value::as_str),
                        product.get("name").and_then(Value::as_str),
                    ) {
                        out.insert(id.to_string(), name.to_string());
                    }
                }
            }
        }
        out
    }

    pub fn category_ids(&self) -> Vec<String> {
        self.categories
            .iter()
            .filter_map(|c| c.get("id").and_then(Value::as_str).map(str::to_string))
            .collect()
    }

    pub fn price_of(&self, product_id: &str) -> Option<f64> {
        self.prices().get(product_id).copied()
    }

    /// Aplica un payload del backend y devuelve qué cambió.
    ///
    /// Acepta el formato viejo (`Category[]`) y el nuevo (`{categories, storeId}`).
    /// Un payload de otro local se descarta: la caja sólo acepta datos de su local.
    pub fn apply(&mut self, payload: &Value, expected_store: &str) -> Result<Change, String> {
        let (incoming, store_id) = match payload {
            Value::Array(_) => (payload, None),
            Value::Object(_) => {
                let store = match payload.get("storeId") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(s)) => Some(s.clone()),
                    Some(other) => return Err(format!("storeId inválido: {other}")),
                };
                match payload.get("categories") {
                    Some(Value::Array(_)) => (payload.get("categories").unwrap(), store),
                    _ => return Err("payload sin categories".to_string()),
                }
            }
            other => return Err(format!("payload inválido: {other}")),
        };

        if let Some(store) = &store_id {
            if store != expected_store {
                return Ok(Change::ForeignStore {
                    store_id: Some(store.clone()),
                });
            }
        }

        let categories = incoming
            .as_array()
            .ok_or_else(|| "categories no es un arreglo".to_string())?
            .clone();

        let before = self.prices();
        self.categories = categories;
        let after = self.prices();

        let mut deltas = Vec::new();
        for (id, price) in &after {
            match before.get(id) {
                Some(previous) if previous == price => {}
                previous => deltas.push(PriceDelta {
                    product_id: id.clone(),
                    from: previous.copied(),
                    to: *price,
                }),
            }
        }

        Ok(Change::Applied { deltas })
    }
}

#[cfg(test)]
mod unit {
    use super::*;
    use serde_json::json;

    #[test]
    fn legacy_array_payload_is_accepted() {
        let mut state = PriceState::new();
        let payload = json!([{ "id": "vacuno", "label": "VACUNO", "products": [
            { "id": "bola-lomo", "name": "BOLA DE LOMO", "pricePerUnit": 1250.75 }
        ]}]);
        let change = state.apply(&payload, "alemanes").expect("apply");
        assert!(matches!(change, Change::Applied { .. }));
        assert_eq!(state.price_of("bola-lomo"), Some(1250.75));
    }
}
