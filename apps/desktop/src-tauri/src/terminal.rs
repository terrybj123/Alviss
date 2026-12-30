//! The embedded terminal (2026-12-30).
//!
//! A real PTY, not a pipe: `claude`, `opencode` and every other TUI ask
//! `isatty()` first and a pipe would make them refuse — or fall back to a
//! crippled mode. The shell is spawned into a pseudo-terminal; its output is
//! read in a thread and sent to the renderer as base64 (raw bytes, because a
//! UTF-8 sequence can split across two reads), where xterm.js is the emulator.
//!
//! One session per window: the renderer owns the id, opens it when the panel
//! opens and closes it when the panel is closed (or the process exits).

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, State};

#[derive(Clone, Default)]
pub struct TerminalHub {
    sessions: Arc<Mutex<HashMap<String, TerminalSession>>>,
}

struct TerminalSession {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    killer: Box<dyn ChildKiller + Send + Sync>,
}

/// `terminal-data`: output bytes, base64. The names are camelCase because the
/// renderer reads `id` / `data` — serde renames must match on both sides (the
/// LLM stream taught that lesson the hard way, 2026-11-15).
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DataPayload {
    id: String,
    data: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExitPayload {
    id: String,
    code: Option<i32>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// The user's login shell. A GUI app inherits launchd's small PATH, so the
/// shell is started as a login shell (`-l`) on Unix: zsh reads /etc/zprofile,
/// which runs path_helper — the same PATH an ordinary Terminal window sees.
fn shell_command(cwd: &str) -> CommandBuilder {
    #[cfg(windows)]
    {
        let mut cmd = CommandBuilder::new_default_prog();
        cmd.cwd(cwd);
        return cmd;
    }
    #[cfg(not(windows))]
    {
        let fallback = if cfg!(target_os = "macos") { "/bin/zsh" } else { "/bin/bash" };
        let shell = std::env::var("SHELL")
            .ok()
            .filter(|s| std::path::Path::new(s).is_file())
            .unwrap_or_else(|| fallback.to_string());
        let mut cmd = CommandBuilder::new(shell);
        cmd.arg("-l");
        cmd.cwd(cwd);
        cmd
    }
}

#[tauri::command]
pub fn terminal_open(
    app: AppHandle,
    hub: State<'_, TerminalHub>,
    id: String,
    cols: u16,
    rows: u16,
    cwd: String,
) -> Result<(), String> {
    if lock(&hub.sessions).contains_key(&id) {
        return Err("a terminal session with that id already exists".to_string());
    }

    // The vault root is the working directory; if it has gone away (vault
    // closed) fall back to home rather than failing to open at all.
    let dir = if std::path::Path::new(&cwd).is_dir() {
        cwd
    } else {
        std::env::var("HOME").unwrap_or_else(|_| "/".to_string())
    };

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: rows.max(2),
            cols: cols.max(2),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| e.to_string())?;

    let mut cmd = shell_command(&dir);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "Alviss");

    let mut child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    drop(pair.slave);

    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;
    let killer = child.clone_killer();

    lock(&hub.sessions).insert(
        id.clone(),
        TerminalSession {
            master: pair.master,
            writer,
            killer,
        },
    );

    let hub_inner = hub.inner().clone();
    let app_for_thread = app.clone();
    let id_for_thread = id.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let _ = app_for_thread.emit(
                        "terminal-data",
                        DataPayload {
                            id: id_for_thread.clone(),
                            data: B64.encode(&buf[..n]),
                        },
                    );
                }
                Err(_) => break,
            }
        }
        // The shell has ended (exit, ^D, or terminal_close killed it).
        let code = child.wait().ok().map(|s| s.exit_code() as i32);
        lock(&hub_inner.sessions).remove(&id_for_thread);
        let _ = app_for_thread.emit(
            "terminal-exit",
            ExitPayload {
                id: id_for_thread.clone(),
                code,
            },
        );
    });

    Ok(())
}

#[tauri::command]
pub fn terminal_write(hub: State<'_, TerminalHub>, id: String, data: String) -> Result<(), String> {
    let mut guard = lock(&hub.sessions);
    let session = guard.get_mut(&id).ok_or("no such terminal session")?;
    session
        .writer
        .write_all(data.as_bytes())
        .map_err(|e| e.to_string())?;
    session.writer.flush().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn terminal_resize(
    hub: State<'_, TerminalHub>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let guard = lock(&hub.sessions);
    let session = guard.get(&id).ok_or("no such terminal session")?;
    session
        .master
        .resize(PtySize {
            rows: rows.max(2),
            cols: cols.max(2),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn terminal_close(hub: State<'_, TerminalHub>, id: String) -> Result<(), String> {
    let removed = lock(&hub.sessions).remove(&id);
    match removed {
        Some(mut session) => {
            // The reader thread sees EOF, waits for the child and emits the
            // terminal-exit event; killing here is what makes that happen.
            let _ = session.killer.kill();
            Ok(())
        }
        None => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A PTY is not a pipe: the child must see a terminal. `test -t 1` is the
    /// same question the TUIs ask.
    #[test]
    fn the_child_sees_a_terminal() {
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        let mut cmd = CommandBuilder::new("/bin/sh");
        cmd.args(["-c", "if [ -t 1 ]; then printf 'tty'; else printf 'notty'; fi"]);
        let mut child = pair.slave.spawn_command(cmd).unwrap();
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader().unwrap();
        let mut out = Vec::new();
        let mut buf = [0u8; 1024];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => out.extend_from_slice(&buf[..n]),
                Err(_) => break,
            }
        }
        let _ = child.wait();
        let text = String::from_utf8_lossy(&out);
        assert!(text.contains("tty"), "expected a tty, got {text:?}");
    }
}
