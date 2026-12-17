#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{net::{SocketAddr, TcpStream}, time::Duration};
use tauri::{webview::NewWindowResponse, WebviewUrl, WebviewWindowBuilder};

const LOCAL: &str = "http://127.0.0.1:3000/";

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

fn dashboard_ready() -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], 3000));
    TcpStream::connect_timeout(&addr, Duration::from_millis(350)).is_ok()
}

fn open_external(url: &tauri::Url) {
    // ChatGPT sign-in and Manage usage leave the webview. Tokens stay on the core.
    if external_browser(url) {
        if let Err(error) = open::that(url.as_str()) {
            eprintln!("Could not open link: {error}");
        }
    }
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let initial = if dashboard_ready() {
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
                        && url.username().is_empty() && url.password().is_none();
                    let bundled = url.scheme() == "http"
                        && url.host_str() == Some("tauri.localhost")
                        && url.port().is_none()
                        && url.username().is_empty() && url.password().is_none();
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
        .run(tauri::generate_context!())
        .expect("NEXUS desktop shell failed");
}
