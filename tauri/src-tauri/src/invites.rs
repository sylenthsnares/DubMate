use crate::state::SharedState;
use std::sync::Mutex;
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

#[derive(Default)]
pub struct Inbox(Mutex<Pending>);

#[derive(Default)]
struct Pending {
    ready: bool,
    code: Option<String>,
}

fn parse(link: &str) -> Option<String> {
    let code = link.strip_prefix("dubmate://join/")?;
    ((3..=16).contains(&code.len())
        && code.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
    .then(|| code.to_ascii_uppercase())
}

pub fn setup(app: &AppHandle) {
    #[cfg(not(target_os = "macos"))]
    {
        let args: Vec<_> = std::env::args().skip(1).collect();
        receive(app, args.iter().map(String::as_str));
    }
    #[cfg(target_os = "macos")]
    {
        use tauri_plugin_deep_link::DeepLinkExt;
        let handle = app.clone();
        app.deep_link().on_open_url(move |event| {
            receive(&handle, event.urls().iter().map(|url| url.as_str()));
        });
    }
}

pub fn receive<'a>(app: &AppHandle, mut args: impl Iterator<Item = &'a str>) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    let Some(code) = args.find_map(parse) else { return };
    let inbox = app.state::<Inbox>();
    let mut pending = inbox.0.lock().unwrap();
    if !pending.ready {
        pending.code = Some(code);
        return;
    }
    drop(pending);
    let Some(window) = app.get_webview_window("main") else { return };
    // A remote room can be showing. Never pass the new invite into that page.
    app.dialog()
        .message(format!(
            "Open room {code}? This leaves the current screen. Finish any recording and save your work first."
        ))
        .title("Open in DubMate Studio")
        .buttons(MessageDialogButtons::OkCancel)
        .show(move |accepted| {
            if !accepted {
                return;
            }
            let state = window.state::<SharedState>();
            let Some(port) = state.0.lock().unwrap().engine_port else {
                return;
            };
            let inbox = window.state::<Inbox>();
            inbox.0.lock().unwrap().code = Some(code);
            if window.navigate(format!("http://127.0.0.1:{port}/").parse().unwrap()).is_err() {
                inbox.0.lock().unwrap().code = None;
            }
        });
}

#[tauri::command]
pub fn take_invite(
    window: WebviewWindow,
    state: tauri::State<'_, SharedState>,
    inbox: tauri::State<'_, Inbox>,
) -> Option<String> {
    let url = window.url().ok()?;
    let port = state.0.lock().unwrap().engine_port?;
    if url.scheme() != "http"
        || url.host_str() != Some("127.0.0.1")
        || url.port_or_known_default() != Some(port)
        || url.path() != "/"
    {
        return None;
    }
    let mut pending = inbox.0.lock().unwrap();
    pending.ready = true;
    pending.code.take()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_room_codes() {
        assert_eq!(parse("dubmate://join/dub-123").as_deref(), Some("DUB-123"));
        for bad in ["ab", "12345678901234567", "../AAA", "ABC?url=x", "ABC#x", "ABC%20", "https://example.org"] {
            assert_eq!(parse(&format!("dubmate://join/{bad}")), None);
        }
    }
}
