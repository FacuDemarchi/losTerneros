//! Cliente HTTP/1.1 mínimo: sólo lo que la caja necesita (`GET` y `POST` a un
//! servidor loopback). Sin dependencias: `std::net` + `std::io`.

use std::io::{ErrorKind, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

/// Destino HTTP (`http://host:puerto`).
#[derive(Debug, Clone)]
pub struct Endpoint {
    host: String,
    port: u16,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Response {
    pub status: u16,
    pub body: String,
}

/// Error de transporte. `Timeout` es información, no falla: en el transporte
/// *polling* de Engine.IO el servidor mantiene el `GET` abierto hasta tener algo
/// que mandar, así que un timeout significa "todavía no hay paquetes".
#[derive(Debug, Clone)]
pub enum HttpError {
    Timeout,
    Io(String),
    Parse(String),
}

impl std::fmt::Display for HttpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            HttpError::Timeout => write!(f, "timeout de lectura"),
            HttpError::Io(detail) => write!(f, "{detail}"),
            HttpError::Parse(detail) => write!(f, "{detail}"),
        }
    }
}

impl std::error::Error for HttpError {}

impl From<HttpError> for String {
    fn from(err: HttpError) -> Self {
        err.to_string()
    }
}

impl Endpoint {
    pub fn parse(base: &str) -> Result<Self, String> {
        let rest = base
            .strip_prefix("http://")
            .ok_or_else(|| format!("se esperaba http:// loopback, llegó {base}"))?;
        let rest = rest.trim_end_matches('/');
        match rest.rsplit_once(':') {
            Some((host, port)) => Ok(Endpoint {
                host: host.to_string(),
                port: port
                    .parse::<u16>()
                    .map_err(|e| format!("puerto inválido en {base}: {e}"))?,
            }),
            None => Ok(Endpoint {
                host: rest.to_string(),
                port: 80,
            }),
        }
    }

    pub fn base(&self) -> String {
        format!("http://{}:{}", self.host, self.port)
    }
}

/// Ejecuta una request y devuelve status + cuerpo ya decodificado (chunked o no).
/// Un timeout de lectura se reporta como [`HttpError::Timeout`].
pub fn request(
    endpoint: &Endpoint,
    method: &str,
    target: &str,
    body: Option<&str>,
    read_timeout: Duration,
) -> Result<Response, HttpError> {
    request_until(endpoint, method, target, body, read_timeout, &|| false)
}

/// Igual que [`request`], pero si el servidor mantiene la respuesta abierta
/// (long-poll de Engine.IO) sigue esperando mientras `abort` diga que no hay que
/// cortar. Así el *polling* no abandona requests que el servidor aún considera
/// en vuelo, y una partición se atiende en el próximo vencimiento de
/// `read_timeout`.
pub fn request_until(
    endpoint: &Endpoint,
    method: &str,
    target: &str,
    body: Option<&str>,
    read_timeout: Duration,
    abort: &dyn Fn() -> bool,
) -> Result<Response, HttpError> {
    let addr = format!("{}:{}", endpoint.host, endpoint.port);
    let sock_addr = addr
        .to_socket_addrs()
        .map_err(|e| HttpError::Io(format!("resolver {addr}: {e}")))?
        .next()
        .ok_or_else(|| HttpError::Io(format!("sin dirección para {addr}")))?;

    let mut stream = TcpStream::connect_timeout(&sock_addr, Duration::from_secs(3))
        .map_err(|e| HttpError::Io(format!("conectar {addr}: {e}")))?;
    stream
        .set_read_timeout(Some(read_timeout))
        .map_err(|e| HttpError::Io(format!("read_timeout: {e}")))?;
    stream
        .set_write_timeout(Some(Duration::from_secs(3)))
        .map_err(|e| HttpError::Io(format!("write_timeout: {e}")))?;

    let payload = body.unwrap_or("");
    let mut head = format!(
        "{method} {target} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nAccept: text/plain, */*\r\n"
    );
    if body.is_some() {
        head.push_str("Content-Type: text/plain;charset=UTF-8\r\n");
        head.push_str(&format!("Content-Length: {}\r\n", payload.len()));
    }
    head.push_str("\r\n");
    stream
        .write_all(head.as_bytes())
        .and_then(|_| stream.write_all(payload.as_bytes()))
        .and_then(|_| stream.flush())
        .map_err(|e| HttpError::Io(format!("enviar request: {e}")))?;

    let mut raw = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => raw.extend_from_slice(&buf[..n]),
            Err(e) if e.kind() == ErrorKind::WouldBlock || e.kind() == ErrorKind::TimedOut => {
                if abort() {
                    return Err(HttpError::Timeout);
                }
                continue;
            }
            Err(e) => return Err(HttpError::Io(format!("leer respuesta: {e}"))),
        }
    }
    parse_response(&raw).map_err(HttpError::Parse)
}

fn parse_response(raw: &[u8]) -> Result<Response, String> {
    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "respuesta HTTP sin cabeceras completas".to_string())?;
    let head = String::from_utf8_lossy(&raw[..split]).to_string();
    let body = &raw[split + 4..];

    let mut lines = head.split("\r\n");
    let status_line = lines.next().unwrap_or_default();
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or_else(|| format!("status HTTP ilegible: {status_line:?}"))?;

    let chunked = lines.clone().any(|line| {
        let lower = line.to_ascii_lowercase();
        lower.starts_with("transfer-encoding:") && lower.contains("chunked")
    });

    let body = if chunked {
        decode_chunked(body)?
    } else {
        body.to_vec()
    };

    Ok(Response {
        status,
        body: String::from_utf8_lossy(&body).to_string(),
    })
}

fn decode_chunked(mut data: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    loop {
        let line_end = data
            .windows(2)
            .position(|w| w == b"\r\n")
            .ok_or_else(|| "chunk sin fin de línea".to_string())?;
        let size_str = String::from_utf8_lossy(&data[..line_end]).to_string();
        let size_str = size_str.split(';').next().unwrap_or("").trim().to_string();
        let size = usize::from_str_radix(&size_str, 16)
            .map_err(|e| format!("chunk size inválido {size_str:?}: {e}"))?;
        data = &data[line_end + 2..];
        if size == 0 {
            return Ok(out);
        }
        if data.len() < size + 2 {
            return Err("chunk truncado".to_string());
        }
        out.extend_from_slice(&data[..size]);
        data = &data[size + 2..];
    }
}

#[cfg(test)]
mod unit {
    use super::*;

    #[test]
    fn parses_plain_body() {
        let raw = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok";
        let resp = parse_response(raw).expect("parse");
        assert_eq!(resp.status, 200);
        assert_eq!(resp.body, "ok");
    }

    #[test]
    fn parses_chunked_body() {
        let raw = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n2\r\nde\r\n0\r\n\r\n";
        let resp = parse_response(raw).expect("parse");
        assert_eq!(resp.body, "abcde");
    }

    #[test]
    fn endpoint_parses_loopback_base() {
        let ep = Endpoint::parse("http://127.0.0.1:39011/").expect("parse");
        assert_eq!(ep.base(), "http://127.0.0.1:39011");
    }
}
