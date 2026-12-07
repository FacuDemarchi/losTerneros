//! Cliente Socket.IO (Engine.IO v4, transporte *polling*) suficiente para una
//! caja: abrir sesión, conectarse al namespace por defecto y recibir eventos.
//!
//! Se implementa sobre `http::request` para no agregar un runtime async ni
//! dependencias nuevas: el contrato que se ejercita es el del backend real
//! (`socket.io` v4 sobre HTTP).

use crate::http::{self, Endpoint};
use serde_json::Value;
use std::time::{Duration, Instant};

/// Separador de payloads de Engine.IO v4 en polling.
const PAYLOAD_SEP: char = '\u{1e}';

#[derive(Debug, Clone)]
pub struct Event {
    pub name: String,
    pub data: Value,
}

pub struct LiveLink {
    endpoint: Endpoint,
    sid: Option<String>,
    seq: u64,
}

impl LiveLink {
    pub fn new(endpoint: Endpoint) -> Self {
        LiveLink {
            endpoint,
            sid: None,
            seq: 0,
        }
    }

    fn next_url(&mut self, with_sid: bool) -> String {
        self.seq += 1;
        let sid = match (&self.sid, with_sid) {
            (Some(sid), true) => format!("&sid={sid}"),
            _ => String::new(),
        };
        format!(
            "/socket.io/?EIO=4&transport=polling&t=p{}{sid}",
            self.seq
        )
    }

    /// Handshake: `open` + CONNECT al namespace `/`, esperando el ACK del servidor.
    pub fn connect(&mut self, handshake_budget: Duration) -> Result<(), String> {
        self.sid = None;
        let open_url = self.next_url(false);
        let resp = http::request(
            &self.endpoint,
            "GET",
            &open_url,
            None,
            Duration::from_secs(5),
        )?;
        if resp.status != 200 {
            return Err(format!("handshake HTTP {}", resp.status));
        }
        let open = resp
            .body
            .strip_prefix('0')
            .ok_or_else(|| format!("open inesperado: {:?}", resp.body))?;
        let parsed: Value = serde_json::from_str(open).map_err(|e| format!("open json: {e}"))?;
        let sid = parsed
            .get("sid")
            .and_then(Value::as_str)
            .ok_or_else(|| "open sin sid".to_string())?
            .to_string();
        self.sid = Some(sid);

        self.post_packet("40")?;

        let deadline = Instant::now() + handshake_budget;
        while Instant::now() < deadline {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let packets = self.poll_packets(remaining, &|| false)?;
            if packets.iter().any(|p| p.starts_with("40")) {
                return Ok(());
            }
        }
        Err("sin ACK de conexión del namespace".to_string())
    }

    fn post_packet(&mut self, packet: &str) -> Result<(), String> {
        if self.sid.is_none() {
            return Err("post sin sid".to_string());
        }
        let url = self.next_url(true);
        let resp = http::request(
            &self.endpoint,
            "POST",
            &url,
            Some(packet),
            Duration::from_secs(5),
        )?;
        if resp.status != 200 {
            return Err(format!("POST {packet:?} -> HTTP {}", resp.status));
        }
        Ok(())
    }

    /// Una vuelta de polling: devuelve los eventos recibidos (puede ser vacío).
    /// Responde los `ping` de Engine.IO y traduce `42[...]` a [`Event`].
    /// `abort` permite cortar el long-poll (p. ej. al simular una partición).
    pub fn poll_events(
        &mut self,
        idle_timeout: Duration,
        abort: &dyn Fn() -> bool,
    ) -> Result<Vec<Event>, String> {
        let packets = self.poll_packets(idle_timeout, abort)?;
        let mut events = Vec::new();
        for packet in packets {
            if packet == "2" {
                self.post_packet("3")?;
                continue;
            }
            if packet == "1" {
                return Err("el servidor cerró el transporte".to_string());
            }
            if let Some(rest) = packet.strip_prefix("42") {
                let parsed: Value =
                    serde_json::from_str(rest).map_err(|e| format!("evento json: {e} {rest:?}"))?;
                let name = parsed
                    .get(0)
                    .and_then(Value::as_str)
                    .ok_or_else(|| format!("evento sin nombre: {rest:?}"))?
                    .to_string();
                let data = parsed.get(1).cloned().unwrap_or(Value::Null);
                events.push(Event { name, data });
            }
        }
        Ok(events)
    }

    fn poll_packets(
        &mut self,
        idle_timeout: Duration,
        abort: &dyn Fn() -> bool,
    ) -> Result<Vec<String>, String> {
        let url = self.next_url(true);
        let resp = match http::request_until(&self.endpoint, "GET", &url, None, idle_timeout, abort) {
            Ok(resp) => resp,
            Err(http::HttpError::Timeout) => return Err("long-poll cortado".to_string()),
            Err(err) => return Err(err.to_string()),
        };
        if resp.status != 200 {
            return Err(format!("poll HTTP {}: {}", resp.status, resp.body));
        }
        Ok(resp
            .body
            .split(PAYLOAD_SEP)
            .filter(|p| !p.is_empty())
            .map(str::to_string)
            .collect())
    }
}
