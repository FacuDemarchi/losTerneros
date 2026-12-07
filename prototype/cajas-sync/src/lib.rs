//! Prototipo de sincronización de precios web -> cajas (ver README.md).
//!
//! Piezas:
//! - [`model::PriceState`]: estado de precios de una caja (sin inventar datos).
//! - [`http`]: cliente HTTP/1.1 mínimo sobre `std::net` (loopback).
//! - [`socket`]: cliente Socket.IO/Engine.IO v4 por *polling* sobre ese cliente HTTP.
//! - `bin/caja.rs`: el proceso de caja que usa las tres cosas.

pub mod http;
pub mod model;
pub mod socket;
