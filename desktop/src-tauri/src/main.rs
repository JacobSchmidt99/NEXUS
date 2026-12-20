#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    io::{Read, Write},
    net::{SocketAddr, TcpListener, TcpStream},
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{webview::NewWindowResponse, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_shell::{process::CommandChild, ShellExt};

const HOST: &str = "127.0.0.1";
const PREFERRED_PORT: u16 = 3000;

struct SidecarState(Mutex<Option<CommandChild>>);

fn local_origin(port: u16) -> String {
    format!("http://{HOST}:{port}/")
}

fn redirect_uri(port: u16) -> String {
    format!("http://{HOST}:{port}/api/auth/chatgpt/callback")
}

fn choose_loopback_port(preferred: u16) -> std::io::Result<u16> {
    if TcpListener::bind((HOST, preferred)).is_ok() {
        return Ok(preferred);
    }
    let listener = TcpListener::bind((HOST, 0))?;
    Ok(listener.local_addr()?.port())
}

fn external_browser(url: &tauri::Url) -> bool {
    let host = url.host_str();
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(
            host,
            Some("auth.openai.com") | Some("chatgpt.com") | Some("claude.ai") | Some("grok.com")
        )
}

fn open_external(url: &tauri::Url) {
    if external_browser(url) {
        if let Err(error) = open::that(url.as_str()) {
            eprintln!("Could not open link: {error}");
        }
    }
}

fn health_response_ok(body: &str) -> bool {
    let status_ok = body.starts_with("HTTP/1.0 200") || body.starts_with("HTTP/1.1 200");
    let nexus_body = (body.contains("\"status\": \"ok\"") || body.contains("\"status\":\"ok\""))
        && body.contains("\"mode\"")
        && body.contains("\"provider_calls\"");
    status_ok && nexus_body
}

fn health_ok(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_millis(250)) {
        Ok(stream) => stream,
        Err(_) => return false,
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(400)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(400)));
    let request = format!("GET /api/health HTTP/1.0\r\nHost: {HOST}:{port}\r\n\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut body = String::new();
    let _ = stream.read_to_string(&mut body);
    health_response_ok(&body)
}

fn wait_for_health(port: u16, timeout: Duration) -> bool {
    let start = Instant::now();
    while start.elapsed() < timeout {
        if health_ok(port) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    false
}

fn stop_sidecar(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<SidecarState>() {
        if let Ok(mut slot) = state.0.lock() {
            if let Some(child) = slot.take() {
                let _ = child.kill();
            }
        }
    }
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .manage(SidecarState(Mutex::new(None)))
        .setup(|app| {
            let port = choose_loopback_port(PREFERRED_PORT)?;
            let port_arg = port.to_string();
            let origin = local_origin(port);
            let redirect = redirect_uri(port);
            let sidecar = app.shell().sidecar("nexus-server")?;
            let parent = std::process::id().to_string();
            let (mut rx, child) = sidecar
                .args(["--host", HOST, "--port", &port_arg, "--parent-pid", &parent])
                .env("NEXUS_PORT", &port_arg)
                .env("NEXUS_CHATGPT_REDIRECT_URI", &redirect)
                .spawn()?;
            if let Ok(mut slot) = app.state::<SidecarState>().0.lock() {
                *slot = Some(child);
            }
            tauri::async_runtime::spawn(async move {
                while rx.recv().await.is_some() {}
            });

            let ready = wait_for_health(port, Duration::from_secs(30));
            let initial = if ready {
                WebviewUrl::External(origin.parse()?)
            } else {
                WebviewUrl::App("index.html".into())
            };
            WebviewWindowBuilder::new(app, "main", initial)
                .title("NEXUS")
                .inner_size(1280.0, 840.0)
                .min_inner_size(760.0, 600.0)
                .on_navigation(move |url| {
                    let local_dashboard = url.scheme() == "http"
                        && url.host_str() == Some(HOST)
                        && url.port() == Some(port)
                        && url.username().is_empty()
                        && url.password().is_none();
                    let bundled = url.scheme() == "http"
                        && url.host_str() == Some("tauri.localhost")
                        && url.port().is_none()
                        && url.username().is_empty()
                        && url.password().is_none();
                    if !local_dashboard && !bundled {
                        open_external(url);
                    }
                    local_dashboard || bundled
                })
                .on_new_window(|url, _features| {
                    open_external(&url);
                    NewWindowResponse::Deny
                })
                .build()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("NEXUS desktop shell failed")
        .run(|app, event| {
            if matches!(event, RunEvent::Exit | RunEvent::ExitRequested { .. }) {
                stop_sidecar(app);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefers_free_preferred_port() {
        let held = TcpListener::bind((HOST, 0)).unwrap();
        let preferred = held.local_addr().unwrap().port();
        drop(held);
        assert_eq!(choose_loopback_port(preferred).unwrap(), preferred);
    }

    #[test]
    fn falls_back_when_preferred_port_is_busy() {
        let held = TcpListener::bind((HOST, 0)).unwrap();
        let preferred = held.local_addr().unwrap().port();
        let chosen = choose_loopback_port(preferred).unwrap();
        assert_ne!(chosen, preferred);
        let probe = TcpListener::bind((HOST, chosen)).unwrap();
        drop(probe);
        drop(held);
    }

    #[test]
    fn health_requires_nexus_payload() {
        let nexus = "HTTP/1.0 200 OK\r\n\r\n{\"status\":\"ok\",\"mode\":\"simulation\",\"provider_calls\":0,\"extra_budget_usd\":0}";
        let generic = "HTTP/1.0 200 OK\r\n\r\n{\"status\":\"ok\"}";
        assert!(health_response_ok(nexus));
        assert!(!health_response_ok(generic));
        assert!(!health_response_ok("HTTP/1.0 404 NOT FOUND\r\n\r\n{\"status\":\"ok\",\"mode\":\"simulation\",\"provider_calls\":0}"));
    }
}
