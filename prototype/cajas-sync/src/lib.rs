//! Prototipo de sincronización de precios web -> cajas.
//!
//! Piezas:
//! - [`model::PriceState`]: estado de precios de una caja (sin inventar datos).
//! - [`http`]: cliente HTTP/1.1 mínimo sobre `std::net` (loopback).
//! - [`socket`]: cliente Socket.IO/Engine.IO v4 por *polling* sobre ese cliente HTTP.

pub mod http;
pub mod model;
pub mod socket;
