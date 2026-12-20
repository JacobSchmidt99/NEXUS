#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    io::{Read, Write},
    net::{SocketAddr, TcpStream},
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{webview::NewWindowResponse, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_shell::{process::CommandChild, ShellExt};

const HOST: &str = "127.0.0.1";
const PORT: u16 = 3000;
const LOCAL: &str = "http://127.0.0.1:3000/";

struct SidecarState(Mutex<Option<CommandChild>>);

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

fn health_ok() -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], PORT));
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_millis(250)) {
        Ok(stream) => stream,
        Err(_) => return false,
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(400)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(400)));
    if stream
        .write_all(b"GET /api/health HTTP/1.0\r\nHost: 127.0.0.1:3000\r\n\r\n")
        .is_err()
    {
        return false;
    }
    let mut body = String::new();
    let _ = stream.read_to_string(&mut body);
    body.contains("200") && body.contains("\"status\"")
}

fn wait_for_health(timeout: Duration) -> bool {
    let start = Instant::now();
    while start.elapsed() < timeout {
        if health_ok() {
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
            let sidecar = app.shell().sidecar("nexus-server")?;
            let parent = std::process::id().to_string();
            let (mut rx, child) = sidecar
                .args(["--host", HOST, "--port", "3000", "--parent-pid", &parent])
                .spawn()?;
            if let Ok(mut slot) = app.state::<SidecarState>().0.lock() {
                *slot = Some(child);
            }
            tauri::async_runtime::spawn(async move {
                while rx.recv().await.is_some() {}
            });

            let ready = wait_for_health(Duration::from_secs(30));
            let initial = if ready {
                WebviewUrl::External(LOCAL.parse()?)
            } else {
                WebviewUrl::App("index.html".into())
            };
            WebviewWindowBuilder::new(app, "main", initial)
                .title("NEXUS")
                .inner_size(1280.0, 840.0)
                .min_inner_size(760.0, 600.0)
                .on_navigation(|url| {
                    let local_dashboard = url.scheme() == "http"
                        && url.host_str() == Some("127.0.0.1")
                        && url.port() == Some(3000)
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
