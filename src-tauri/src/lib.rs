// Tauri application entry. The routing planner UI is pure frontend; the Rust
// shell hosts the webview, registers the dialog plugin (native open/save panels),
// and exposes file IO as app commands. These are used only when the UI runs
// inside Tauri; a plain browser falls back to <a download> / <input type=file>.
// The vd module adds live hardware control over the Device Center broker.

use std::fs;
use std::path::{Path, PathBuf};
use tauri::State;

mod fileaccess;
mod instance;
mod keepawake;
mod midi;
mod midiwin;
mod vd;
mod winfit;
mod winstate;

#[cfg(desktop)]
use winstate::{
    capture_window_scale, reset_window_state_plugin, save_window_scales, saved_window_scale,
    saved_window_state, window_state_plugin, ClosedWindowScales, Saved, WINDOW_STATE_FLAGS,
};

/// The main window's label, shared with the Edit menu's delivery target and with
/// the MIDI window's parent lookup. It is also what `capabilities/default.json`
/// names, so the string exists in two places that cannot be merged — one more is
/// one too many.
pub const MAIN_WINDOW: &str = "main";

/// The launch flag that clears remembered state. Spelled once because it is now
/// answered in three parts — the frontend's localStorage, the geometry file and the
/// recent-plans list (`fileaccess.rs`) —
/// and a rename that reached only one would leave a half-reset that nothing fails
/// on.
#[cfg(desktop)]
const RESET_STORAGE_FLAG: &str = "--reset-storage";

// Every error a command returns is a stable kebab-case code, optionally followed
// by ": " and a technical detail (an OS message, a path, an address). The frontend
// localizes the code and shows the detail as-is (src/i18n error.shell) — a raw
// message would reach a Japanese dialog in English. Codes here: file-not-found,
// file-denied, file-io, file-bad-extension, file-no-temp, file-not-granted
// (fileaccess.rs); vd.rs and midi.rs carry
// their own.
// menu-absent / menu-io are the exception: the Edit menu is a nicety, so its caller
// logs them and they are deliberately absent from the localized set.

// The catch-all file IO code, carrying whatever the failure could say for itself.
// Every site that cannot name a cause goes through this, so the prefix is written
// once rather than at each `map_err`.
fn file_io(e: impl std::fmt::Display) -> String {
    format!("file-io: {e}")
}

// Classify a file IO failure so the frontend can name the cause. Only the two
// kinds worth their own wording are separated; everything else keeps the OS text
// as the detail, which is the only information it carries.
fn io_error(e: &std::io::Error) -> String {
    match e.kind() {
        std::io::ErrorKind::NotFound => "file-not-found".to_string(),
        std::io::ErrorKind::PermissionDenied => "file-denied".to_string(),
        _ => file_io(e),
    }
}

// Reject a path whose extension (case-insensitive) is outside the command's
// allowlist, so each file IO command only touches the file kinds its native
// dialog offers.
fn check_extension(path: impl AsRef<Path>, allowed: &[&str]) -> Result<(), String> {
    let ext = path
        .as_ref()
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase());
    match ext {
        Some(e) if allowed.contains(&e.as_str()) => Ok(()),
        _ => Err(format!("file-bad-extension: {}", allowed.join(", "))),
    }
}

// File IO runs on a worker thread (spawn_blocking), like the vd commands below:
// a synchronous command would run on the main thread and stall the webview while
// the disk IO completes.
/// Refuse a read of a path the operator did not choose (`fileaccess.rs`).
fn check_read<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    access: &fileaccess::FileAccess,
    path: &str,
) -> Result<(), String> {
    if access.may_read(fileaccess::data_dir(app).ok().as_deref(), path) {
        Ok(())
    } else {
        Err(fileaccess::NOT_GRANTED.to_string())
    }
}

/// Refuse a write to a path the save dialog did not return this run (`fileaccess.rs`).
fn check_write(access: &fileaccess::FileAccess, path: &str) -> Result<(), String> {
    if access.may_write(path) {
        Ok(())
    } else {
        Err(fileaccess::NOT_GRANTED.to_string())
    }
}

#[tauri::command]
async fn read_text_file(
    app: tauri::AppHandle,
    access: State<'_, fileaccess::FileAccess>,
    path: String,
) -> Result<String, String> {
    check_extension(&path, &["json"])?;
    check_read(&app, &access, &path)?;
    read_text(path).await
}

/// `read_text_file` past its grant check.
async fn read_text(path: String) -> Result<String, String> {
    check_extension(&path, &["json"])?;
    tauri::async_runtime::spawn_blocking(move || {
        fs::read_to_string(read_source(&path, &["json"])?).map_err(|e| io_error(&e))
    })
    .await
    .map_err(file_io)?
}

/// The file a read of `path` opens: the path resolved, with the command's extension
/// allowlist asked again of the resolved file — a link with an allowed name does not
/// make the file it points at one the command may read.
fn read_source(path: &str, allowed: &[&str]) -> Result<PathBuf, String> {
    let real = fs::canonicalize(path).map_err(|e| io_error(&e))?;
    check_extension(&real, allowed)?;
    Ok(real)
}

// Read a URX microSD settings file (.urxf). The bytes travel back as the raw IPC
// response body — a JSON result would serialize the whole file byte-by-byte as a
// number array. Read-only: the app never writes a settings file back.
#[tauri::command]
async fn read_binary_file(
    app: tauri::AppHandle,
    access: State<'_, fileaccess::FileAccess>,
    path: String,
) -> Result<tauri::ipc::Response, String> {
    check_extension(&path, &["urxf"])?;
    check_read(&app, &access, &path)?;
    read_binary(path).await
}

/// `read_binary_file` past its grant check.
async fn read_binary(path: String) -> Result<tauri::ipc::Response, String> {
    check_extension(&path, &["urxf"])?;
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        fs::read(read_source(&path, &["urxf"])?).map_err(|e| io_error(&e))
    })
    .await
    .map_err(file_io)??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Write a file by filling a sibling temp file and renaming it into place, so a
/// failure part-way leaves the previous contents intact. A bare `fs::write`
/// truncates first: a full disk (or a pulled drive) then destroys the only copy
/// on disk before the error is raised, and the app aborting cleanly afterwards
/// no longer helps — there is nothing left to abort back to. The rename is
/// atomic on the same filesystem, which a sibling temp guarantees.
///
/// The destination is resolved first and written THROUGH: a symlink keeps naming
/// the file it points at, that file receives the new contents — and is created
/// there when the link points at nothing yet — and the temp sits beside it, so the
/// rename stays on that file's filesystem. What the operator set on the replaced
/// file carries over to the new one — its mode, and on macOS its extended
/// attributes (Finder tags) and ACL; on Windows the replace itself keeps its ACL,
/// attributes and alternate data streams. A directory this process cannot write
/// fails the save as it stands, with the previous file left whole: nothing is
/// written in place. A file with more than one hard link is replaced the same way,
/// so the name the save went to gets the new file and the other names keep the old
/// contents.
///
/// `allowed` is the calling command's extension allowlist, asked again of the
/// resolved path — a link with an allowed name does not make the file it points at
/// one the command may write.
fn write_atomic(path: &str, bytes: &[u8], allowed: &[&str]) -> Result<(), String> {
    let (target, existing) = write_destination(path)?;
    check_extension(&target, allowed)?;
    // A unique sibling, created exclusively. `{path}.tmp` is a name two writers to the
    // same destination both open — a double-fired save, or a dev build and an installed
    // one exporting to the same file — and the second `write` truncates under the first,
    // so whichever `rename` lands last can install a mixed body over the target: exactly
    // the corruption an atomic write exists to prevent. It also destroyed a pre-existing
    // operator file that happened to be named `plan.json.tmp`.
    let mut tmp = PathBuf::new();
    let mut file = None;
    for n in 0..TEMP_NAMES {
        let mut candidate = target.clone().into_os_string();
        candidate.push(format!(".{}.{n}.tmp", std::process::id()));
        let candidate = PathBuf::from(candidate);
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(f) => {
                tmp = candidate;
                file = Some(f);
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(io_error(&e)),
        }
    }
    let Some(mut file) = file else {
        return Err("file-no-temp".into());
    };
    {
        use std::io::Write;
        // On the device before the rename: a rename that lands ahead of the data leaves, after a
        // power loss, a name that points at nothing written — neither the old file nor the new.
        if let Err(e) = file.write_all(bytes).and_then(|()| sync_to_disk(&file)) {
            drop(file);
            let _ = fs::remove_file(&tmp);
            return Err(io_error(&e));
        }
    }
    drop(file);
    let installed = if existing {
        carry_metadata(&target, &tmp).and_then(|()| replace_existing(&target, &tmp))
    } else {
        fs::rename(&tmp, &target)
    };
    if let Err(e) = installed {
        let _ = fs::remove_file(&tmp);
        return Err(io_error(&e));
    }
    // The rename is an entry in the directory, and on Unix that entry is the directory's to
    // flush: until it is, a power loss can bring back the name as it stood before the save.
    #[cfg(unix)]
    if let Some(dir) = target.parent() {
        open_directory(dir)
            .and_then(|d| sync_to_disk(&d))
            .map_err(|e| io_error(&e))?;
    }
    Ok(())
}

/// A handle on `dir` to flush it through. On macOS it is opened for search rather than for reading:
/// a folder the user may add to but not list (Finder's "Write only (Drop Box)") takes the save, and
/// a read-open of it would fail after the file was already in place.
#[cfg(unix)]
fn open_directory(dir: &std::path::Path) -> std::io::Result<fs::File> {
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::OpenOptionsExt;
        fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_SEARCH)
            .open(dir)
    }
    #[cfg(not(target_os = "macos"))]
    fs::File::open(dir)
}

/// Flush `file` — its contents and what describes them — to the device: `F_FULLFSYNC` on macOS,
/// `fsync` elsewhere on Unix, `FlushFileBuffers` on Windows.
fn sync_to_disk(file: &fs::File) -> std::io::Result<()> {
    #[cfg(test)]
    tests::SYNCS.with(|n| n.set(n.get() + 1));
    file.sync_all()
}

/// The path a write to `path` lands on, and whether a file is there already. An
/// existing destination is its resolved path. A symlink whose target does not exist
/// names that target, followed link by link, so the write creates the file the link
/// points at and the link stays a link. A path that names nothing is itself, new.
fn write_destination(path: &str) -> Result<(PathBuf, bool), String> {
    match fs::canonicalize(path) {
        Ok(real) => return Ok((real, true)),
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(io_error(&e)),
        Err(_) => {}
    }
    let mut at = PathBuf::from(path);
    for _ in 0..LINK_HOPS {
        match fs::symlink_metadata(&at) {
            Ok(meta) if meta.file_type().is_symlink() => {
                let next = fs::read_link(&at).map_err(|e| io_error(&e))?;
                at = match at.parent() {
                    Some(dir) => dir.join(next),
                    None => next,
                };
            }
            Ok(_) => return Ok((at, true)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((at, false)),
            Err(e) => return Err(io_error(&e)),
        }
    }
    Err(file_io("too many levels of symbolic links"))
}

/// How many temp names `write_atomic` tries beside a destination: `{target}.{pid}.{n}.tmp`
/// for each `n` below this.
const TEMP_NAMES: u32 = 64;

/// How many symlinks `write_destination` follows before it gives up on a chain.
const LINK_HOPS: usize = 32;

/// Give the temp file what the operator set on the file it replaces: the mode, and
/// on macOS the extended attributes and the ACL. `copyfile` is asked for those two
/// alone — its STAT half would also stamp the replaced file's modification time on
/// the new contents. Windows carries all of it in `replace_existing`.
fn carry_metadata(from: &Path, to: &Path) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::ffi::OsStrExt;
        let c = |p: &Path| {
            std::ffi::CString::new(p.as_os_str().as_bytes())
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))
        };
        let (src, dst) = (c(from)?, c(to)?);
        // SAFETY: both are NUL-terminated paths that outlive the call, and a null state
        // asks copyfile to allocate and free its own.
        let rc = unsafe {
            libc::copyfile(
                src.as_ptr(),
                dst.as_ptr(),
                std::ptr::null_mut(),
                libc::COPYFILE_ACL | libc::COPYFILE_XATTR,
            )
        };
        if rc < 0 {
            return Err(std::io::Error::last_os_error());
        }
    }
    #[cfg(unix)]
    fs::set_permissions(to, fs::metadata(from)?.permissions())?;
    #[cfg(not(unix))]
    let _ = (from, to);
    Ok(())
}

/// Put the temp file in the place of an existing one.
#[cfg(not(windows))]
fn replace_existing(target: &Path, tmp: &Path) -> std::io::Result<()> {
    fs::rename(tmp, target)
}

/// Put the temp file in the place of an existing one with `ReplaceFileW`, which
/// merges the replaced file's ACL, attributes and alternate data streams into the
/// replacement; a plain rename would leave the replacement's own. A merge that
/// fails fails the replace, and the replaced file keeps its contents.
///
/// Two failures are finished with a rename instead: a destination that is gone by
/// now, which leaves nothing to merge, and the one where the replaced file has
/// already been removed and the replacement still carries its temp name — moving it
/// is what completes the replace rather than leaving neither under the name.
#[cfg(windows)]
fn replace_existing(target: &Path, tmp: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_UNABLE_TO_MOVE_REPLACEMENT};
    use windows_sys::Win32::Storage::FileSystem::ReplaceFileW;
    let wide = |p: &Path| -> Vec<u16> { p.as_os_str().encode_wide().chain(Some(0)).collect() };
    let (replaced, replacement) = (wide(target), wide(tmp));
    // SAFETY: both are NUL-terminated wide paths that outlive the call; the backup name
    // and the two reserved arguments are null, as the call allows.
    let ok = unsafe {
        ReplaceFileW(
            replaced.as_ptr(),
            replacement.as_ptr(),
            std::ptr::null(),
            0,
            std::ptr::null(),
            std::ptr::null(),
        )
    };
    if ok != 0 {
        return Ok(());
    }
    let e = std::io::Error::last_os_error();
    match e.raw_os_error().map(|code| code as u32) {
        Some(ERROR_FILE_NOT_FOUND | ERROR_UNABLE_TO_MOVE_REPLACEMENT) => fs::rename(tmp, target),
        _ => Err(e),
    }
}

#[tauri::command]
async fn write_text_file(
    access: State<'_, fileaccess::FileAccess>,
    path: String,
    contents: String,
) -> Result<(), String> {
    const ALLOWED: &[&str] = &["json", "md"];
    check_extension(&path, ALLOWED)?;
    check_write(&access, &path)?;
    tauri::async_runtime::spawn_blocking(move || write_atomic(&path, contents.as_bytes(), ALLOWED))
        .await
        .map_err(file_io)?
}

// Image export (PNG / PDF). The payload travels as the raw IPC request body — a
// JSON argument would serialize a multi-MB image byte-by-byte as a number array —
// and the destination path rides in the percent-encoded x-file-path header.
#[tauri::command]
async fn write_binary_file(
    access: State<'_, fileaccess::FileAccess>,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("file-io: expected a raw request body".to_string());
    };
    // The frontend sends the path encodeURIComponent-ed, because raw header
    // values must stay ASCII while paths can hold non-ASCII characters.
    let path = percent_encoding::percent_decode_str(
        request
            .headers()
            .get("x-file-path")
            .ok_or("file-io: missing x-file-path header")?
            .to_str()
            .map_err(file_io)?,
    )
    .decode_utf8()
    .map_err(file_io)?
    .into_owned();
    const ALLOWED: &[&str] = &["png", "pdf"];
    check_extension(&path, ALLOWED)?;
    check_write(&access, &path)?;
    let bytes = bytes.clone();
    tauri::async_runtime::spawn_blocking(move || write_atomic(&path, &bytes, ALLOWED))
        .await
        .map_err(file_io)?
}

// Which build is running, for the ledger's own lines. A session's numbers mean
// different things depending on which build produced them, and `tauri dev` and the
// installed app write to the SAME file (the path is derived from the bundle identifier,
// which does not vary by profile) — so without this, a diagnostic run and ordinary use
// interleave with nothing to tell them apart.
//
// Only this half crosses IPC. The version is a compile-time constant the frontend
// already imports from package.json (which `tauri.conf.json` reads too, so the two
// cannot disagree); asking Rust for it would make a value that can never be unavailable
// arrive over a fallible round trip. `debug_assertions` is not derivable that way: it
// describes the binary that opened the broker socket, not the frontend bundle.
/// Whether this is a development binary. The single home of that question: everything
/// which turns on it — what `app_build_kind` reports, and whether the MIDI trace will be
/// written at all — derives from here rather than writing `cfg!` again, so the answers
/// cannot be made to disagree.
fn dev_build() -> bool {
    cfg!(debug_assertions)
}

#[tauri::command]
fn app_build_kind() -> &'static str {
    if dev_build() {
        "dev"
    } else {
        "release"
    }
}

/// A ledger file: its name, and the size it rotates at.
///
/// The two travel together because the cap is a property of the FILE — passed as loose
/// arguments, a call could hand one ledger's name the other's bound and still compile.
struct LogSpec {
    stem: &'static str,
    max: u64,
}

/// Rotate a ledger at its `max`, keeping one previous generation, so the whole record is
/// bounded at roughly twice it. The alternative shapes were an age cap (needs every line
/// parsed) and truncate-from-the-front (rewrites the file on every append); one rotation
/// is the cheapest thing that bounds it.
///
/// Both caps are 2 MiB and neither is derived from the other, because the same byte count
/// buys each a different span: the link ledger's records are per minute, so it holds over
/// a hundred hours and a long session's run is still in the file; the MIDI trace's
/// are around 60 bytes and arrive per MESSAGE, so it holds roughly thirty-five thousand
/// events. Either can move without the other.
const LINK_LEDGER: LogSpec = LogSpec {
    stem: "link-ledger",
    max: 2 * 1024 * 1024,
};
const MIDI_TRACE: LogSpec = LogSpec {
    stem: "midi-trace",
    max: 2 * 1024 * 1024,
};
/// The parameter watch's records are a change or a minute's liveness line each, so the
/// same cap holds weeks of an unattended session.
const PARAM_WATCH: LogSpec = LogSpec {
    stem: "param-watch",
    max: 2 * 1024 * 1024,
};

/// Move a ledger aside when it has grown past `max`, replacing the previous
/// generation. Returns whether it rotated (for the test — nothing else asks).
///
/// Both steps discard their own failure (`let _`, `.is_ok()`), so a rotation that does
/// not happen leaves the caller's line to be appended to the file as it stands.
/// `remove_file` before `rename` because Windows refuses a rename onto an existing path,
/// where Unix would replace it silently — the same call has to mean the same thing on
/// both.
fn rotate_log(path: &std::path::Path, prev: &std::path::Path, max: u64) -> bool {
    if fs::metadata(path).map(|m| m.len()).unwrap_or(0) < max {
        return false;
    }
    let _ = fs::remove_file(prev);
    fs::rename(path, prev).is_ok()
}

/// Whether `line` is ONE ledger line. Named rather than inlined so it can be tested:
/// the command around it needs an AppHandle and a real log directory.
fn log_line_ok(line: &str) -> bool {
    !line.chars().any(char::is_control)
}

/// Append `lines` to the named ledger, and answer with the file's path so a caller can
/// name where it went.
///
/// Both ledgers go through here: the rotation, the one-line-means-one-line rule and the
/// create-on-demand are properties of the FORMAT rather than of either caller, and a
/// second copy of them would let the two drift.
///
/// Append rather than the atomic whole-file write the plan/image exports use: these are
/// records ACROSS sessions — the symptoms they exist for show up after the app is gone,
/// so a session that rewrote the file would erase the evidence of the one before it. It
/// is also why the path is fixed rather than chosen: nothing here is a document the
/// operator saves.
///
/// A line carrying a control character refuses the WHOLE batch rather than being dropped
/// from it. Both halves matter: the link ledger reads an ABSENT session-end record as
/// "nothing closed this session", so a line carrying a newline writes several records in
/// one call and can forge or split the evidence the file exists to keep; and a batch is
/// one caller's contiguous record, so a gap inside it reads exactly like a period in
/// which nothing happened. Other control characters go along because they cannot appear
/// in the JSON these emit and they make a ledger line unreadable in a terminal.
async fn append_log(
    app: &tauri::AppHandle,
    spec: &'static LogSpec,
    lines: Vec<String>,
) -> Result<String, String> {
    use tauri::Manager;
    if lines.iter().any(|l| !log_line_ok(l)) {
        return Err("bad-request: log line carries a control character".into());
    }
    let dir = app.path().app_log_dir().map_err(file_io)?;
    tauri::async_runtime::spawn_blocking(move || {
        append_lines(&dir, spec, &lines)
            .map(|path| path.to_string_lossy().into_owned())
            .map_err(|e| io_error(&e))
    })
    .await
    .map_err(file_io)?
}

/// The append itself, taking the directory rather than resolving it, so it can be tested:
/// everything above it needs an AppHandle, and the batch's arrival as N separate records
/// is the half a rotation test does not reach.
fn append_lines(
    dir: &std::path::Path,
    spec: &LogSpec,
    lines: &[String],
) -> std::io::Result<std::path::PathBuf> {
    use std::io::Write;
    let path = dir.join(format!("{}.jsonl", spec.stem));
    let prev = dir.join(format!("{}.1.jsonl", spec.stem));
    fs::create_dir_all(dir)?;
    rotate_log(&path, &prev, spec.max);
    let mut f = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)?;
    // Joined and written in one call rather than appended line by line, so a batch does
    // not reach the file with another writer's lines between two of its own.
    let mut body = String::new();
    for line in lines {
        body.push_str(line);
        body.push('\n');
    }
    f.write_all(body.as_bytes())?;
    Ok(path)
}

#[tauri::command]
async fn append_link_log(app: tauri::AppHandle, line: String) -> Result<String, String> {
    append_log(&app, &LINK_LEDGER, vec![line]).await
}

/// Append a batch of MIDI trace records.
///
/// Dev builds only. The trace records every message the bridge carries, so it is gated on
/// the BINARY rather than on the page: a release build refuses the command outright, and
/// no page-side flag can turn it on. `import.meta.env.DEV` gates the caller in the bundle
/// and `dev_build` gates the shell — both compile-time, and the second is the half the
/// page cannot reach.
///
/// A batch rather than a line because these arrive per message: a controller sweep is
/// dozens a second, and one round trip per message would put a file open behind each.
#[tauri::command]
async fn append_midi_log(app: tauri::AppHandle, lines: Vec<String>) -> Result<String, String> {
    if !dev_build() {
        return Err("not-available: the MIDI trace is a dev build's diagnostic".into());
    }
    append_log(&app, &MIDI_TRACE, lines).await
}

/// Append a batch of parameter-watch records (`ui/param-watch.ts`). Dev builds only,
/// gated on the binary for the reason `append_midi_log` is.
#[tauri::command]
async fn append_watch_log(app: tauri::AppHandle, lines: Vec<String>) -> Result<String, String> {
    if !dev_build() {
        return Err("not-available: the parameter watch is a dev build's diagnostic".into());
    }
    append_log(&app, &PARAM_WATCH, lines).await
}

// A launch flag that names a one-shot ACTION rather than a capability, consumed by
// the first caller. The frontend asks on every page load, and a webview reload is a
// page load — in `tauri dev` an HMR edit is one — so reading argv each time re-armed
// the action: every reload during an editing session started another device self-test
// on the connected unit, each abandoning the previous run's Rust callbacks mid-flight,
// and a run still sweeping when the process was killed never reached its restore, so
// it left the unit holding a perturbed (silent) state in place of the operator's
// settings.
fn take_launch_action(taken: &std::sync::atomic::AtomicBool, arg: &str) -> bool {
    std::env::args().any(|a| a == arg) && !taken.swap(true, std::sync::atomic::Ordering::SeqCst)
}

// True when launched with --self-test: the frontend runs the device self-test
// once on startup, headless, so it can be driven without the UI. The frontend runs
// it only on a start with experimental mode on (its Preferences row), and otherwise
// logs that it did not start.
#[tauri::command]
fn self_test_requested() -> bool {
    static TAKEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    take_launch_action(&TAKEN, "--self-test")
}

// True when launched with --prepare-modified: the frontend writes a distinctive,
// silent, modified state to the device once on startup and leaves it (no restore),
// so a scene SAVE/RECALL audit can save and diff it. Headless only, and like
// --self-test only on a start with experimental mode on.
#[tauri::command]
fn prepare_modified_requested() -> bool {
    static TAKEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    take_launch_action(&TAKEN, "--prepare-modified")
}

// The model a headless launch action (--self-test, --prepare-modified) runs against, from
// `--model <id>` or `--model=<id>`: the model id as the page names it. None when the launch
// names none, and the action then runs against the plan's model. A `--model` with no id after
// it answers an empty id, which the page refuses as it refuses `--model=`: a launch that meant
// to name a unit and named none does not fall back to the plan's. The page checks the id
// against the models it knows; this only reads it. Not one-shot: it starts nothing itself.
fn launch_model(args: impl IntoIterator<Item = String>) -> Option<String> {
    let mut args = args.into_iter();
    while let Some(arg) = args.next() {
        if arg == "--model" {
            return Some(args.next().unwrap_or_default());
        }
        if let Some(id) = arg.strip_prefix("--model=") {
            return Some(id.to_string());
        }
    }
    None
}

#[tauri::command]
fn launch_model_requested() -> Option<String> {
    launch_model(std::env::args())
}

// True when launched with --reset-storage: the frontend asks this at the top of its
// startup, clears its localStorage (theme / model / meter points / consent gate / …)
// once the answer arrives, and reloads to boot clean. The browser dev app uses the
// ?reset URL instead.
// The window geometry is the one remembered thing that is not in localStorage;
// `reset_window_state_plugin` clears that half, before any window is created.
#[tauri::command]
fn reset_storage_requested() -> bool {
    static TAKEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    take_launch_action(&TAKEN, RESET_STORAGE_FLAG)
}

// Put the main window back where it was, inside a display.
//
// The window cannot be read back at startup, so this corrects the NUMBERS and then
// places the window once. A `set_position` issued from the setup hook is queued, and
// both the hook and `RunEvent::Ready` still report the position the window was BORN
// at — the move only lands once the event loop has run. A read-then-correct at either
// point therefore reads a rectangle that is about to be replaced, which is worse than
// doing nothing: it reports the window as fine and then the restore moves it off the
// display.
//
// So the plugin's own restore is skipped for this window (`skip_initial_state`)
// and its saved rectangle is read here, corrected, and applied. Nothing is read
// back, so nothing can be stale.
//
// A plugin hook was tried instead, so that any future window would inherit the
// correction with nothing to remember: an `on_window_ready` registered after the
// window-state plugin's. **It does not work** — inside that hook the MIDI window
// still reports the position it was BORN at even when the plugin has just restored
// it, because a `set_position` issued from a `window_created` hook is queued the same
// way one issued at startup is. It only lands before `build()` returns, which is why
// `open_midi_window` corrects the window there and not here.
#[cfg(desktop)]
fn restore_main_window(app: &tauri::AppHandle) {
    use tauri::Manager;
    let Some(win) = app.get_webview_window(MAIN_WINDOW) else {
        return;
    };
    restore_window(
        &win.as_ref().window(),
        configured_min_inner(app, MAIN_WINDOW),
        // The main window answers to nothing: its remembered position is its own.
        None,
    );
}

// Put one window back where it was, inside a display. Both windows come through
// here: the plugin's own restore is skipped for both (`skip_initial_state`), because
// it applies a remembered rectangle as PHYSICAL pixels and nothing then knows what
// scale those pixels were measured at — on macOS that halves a rectangle remembered
// on a 1.0 display whenever the window is born on a 2.0 one, before any correction
// of ours gets a look at it.
#[cfg(desktop)]
pub(crate) fn restore_window(
    win: &tauri::Window,
    min_inner: (f64, f64),
    host_of: Option<&tauri::Window>,
) {
    use tauri::Manager;
    let app = win.app_handle();
    // The window's own label rather than one passed in: both call sites would be
    // repeating what the window already knows, and a pair that has to agree is a pair
    // that can disagree.
    let label = win.label();
    let placed = match saved_window_state(app, label) {
        Some(Saved::Rect(s)) => {
            let position = tauri::PhysicalPosition::from(s.position());
            let size = tauri::PhysicalSize::new(s.width, s.height);
            // What scale the remembered rectangle was measured at. Recorded beside
            // it since this change; derived by trial for a file written before that,
            // and only then falling back to the window's own scale factor, which is
            // what every restore used to assume.
            let saved_scale = saved_window_scale(app, label)
                .or_else(|| winfit::saved_rect_scale(win, position, size));
            winfit::place_saved(win, position, size, saved_scale, min_inner, host_of).and_then(
                |()| {
                    if s.maximized {
                        win.maximize()?;
                    }
                    Ok(())
                },
            )
        }
        // A position and a maximized flag remembered without a size: the size is the one
        // the window was built with, as on a first launch, and the rest is put back.
        Some(Saved::Unsized {
            position,
            maximized,
        }) => match position {
            Some(p) => place_at_built_size(win, label, p, min_inner, host_of),
            None => winfit::fit_window(win, min_inner),
        }
        .and_then(|()| {
            if maximized {
                win.maximize()?;
            }
            Ok(())
        }),
        // Nothing saved is a first launch. The platform placed the window and
        // nothing has moved it, so its own reported rectangle is the truth — the
        // ordinary read-then-correct applies. It is still worth doing: the
        // configured size can be taller than a small display's work area.
        None => winfit::fit_window(win, min_inner),
    };
    if let Err(e) = placed {
        eprintln!("window place {label}: {e}");
    }
}

/// Put a window at a remembered outer position with the inner size it was built with.
/// The position is physical at the scale recorded beside it, else derived, else the
/// window's own, as for a whole rectangle. The built size is logical — physical at the
/// window's own scale, which belongs to the display the window was built on — so the
/// derivation tries it at each display's scale, and the size is carried over to the
/// position's scale before `place_saved` reads the two as one rectangle.
#[cfg(desktop)]
fn place_at_built_size(
    win: &tauri::Window,
    label: &str,
    (x, y): (i32, i32),
    min_inner: (f64, f64),
    host_of: Option<&tauri::Window>,
) -> tauri::Result<()> {
    use tauri::Manager;
    let position = tauri::PhysicalPosition::new(x, y);
    let own = win.scale_factor()?;
    let built = win.inner_size()?.to_logical::<f64>(own);
    let logical = (built.width, built.height);
    let scale = saved_window_scale(win.app_handle(), label)
        .or_else(|| winfit::saved_position_scale(win, position, logical))
        .unwrap_or(own);
    let at = |v: f64| (v * scale).round() as u32;
    let size = tauri::PhysicalSize::new(at(logical.0), at(logical.1));
    winfit::place_saved(win, position, size, Some(scale), min_inner, host_of)
}

/// A window's configured minimum INNER size, in LOGICAL pixels, as `winfit` wants
/// it. Read from the running configuration rather than repeated here, so that
/// changing `minWidth` / `minHeight` in `tauri.conf.json` cannot leave a second
/// number behind. Zeroes when the window declares no minimum, which raises
/// nothing.
#[cfg(desktop)]
fn configured_min_inner(app: &tauri::AppHandle, label: &str) -> (f64, f64) {
    let Some(cfg) = app.config().app.windows.iter().find(|w| w.label == label) else {
        return (0.0, 0.0);
    };
    (cfg.min_width.unwrap_or(0.0), cfg.min_height.unwrap_or(0.0))
}

// The third-party license notice bundled as an app resource (cargo-about output;
// release.yml generates it before packaging). A small read of a bundled file, so
// it stays synchronous.
#[tauri::command]
fn third_party_licenses(app: tauri::AppHandle) -> Result<String, String> {
    use tauri::Manager;
    let path = app
        .path()
        .resolve(
            "THIRD_PARTY_LICENSES.html",
            tauri::path::BaseDirectory::Resource,
        )
        .map_err(file_io)?;
    fs::read_to_string(&path).map_err(|e| io_error(&e))
}

// Live control: connect to / set parameters on / disconnect from the URX via the
// Device Center broker. The device GUID stays in Rust; the frontend addresses
// parameters by (param_id, x, y) and an absolute integer value.
//
// Every call blocks on a broker round-trip, so the commands are async and run
// the blocking work on a worker thread (spawn_blocking). A synchronous command
// would run on the main thread and freeze the webview for each round-trip — with
// live sync mirroring every edit, that stalls the UI continuously.
#[tauri::command]
async fn vd_connect(
    webview: tauri::Webview,
    state: State<'_, vd::VdState>,
    model: String,
) -> Result<vd::Connection, String> {
    // Taken BEFORE the handshake, which runs up to ~9 s. A page load inside that window
    // is a teardown for a page that no longer exists, and it cannot cancel this connect
    // — it finds nothing installed yet — so without the generation the session installed
    // under the same label afterwards, orphaned under the page that replaced it.
    let gen = state.page_gen(webview.label());
    let vd::Opened {
        tx,
        device,
        counters,
        outbox,
        package,
    } = tauri::async_runtime::spawn_blocking(move || vd::open(model))
        .await
        .map_err(|_| vd::CONTROL_WORKER_GONE.to_string())??;
    // The epoch identifies this connection: the frontend hands it back to
    // vd_disconnect so a delayed teardown of an earlier session cannot close it.
    // The label identifies its OWNER, which is what decides whether a later page
    // load may tear it down (see the on_page_load hook in `run`).
    let epoch = state
        .install_for_page(tx, counters, outbox, package, webview.label(), gen)
        .ok_or_else(|| {
            "vd-page-gone: the page that asked for this connection reloaded".to_string()
        })?;
    Ok(vd::Connection { device, epoch })
}

// This connection's ledger — what the app has asked of the broker, and what the
// broker failed to answer (see vd::LinkCounters). Synchronous and lock-free by
// design: it reads atomics rather than queueing a command, so a reading taken while
// an ~800 command sweep is running reports now instead of reporting the sweep's
// start. Zeroed when nothing is connected.
#[tauri::command]
fn vd_link_stats(state: State<vd::VdState>) -> vd::LinkStats {
    vd::stats(&state)
}

#[tauri::command]
async fn vd_set(
    state: State<'_, vd::VdState>,
    param_id: u32,
    x: i64,
    y: i64,
    value: i64,
) -> Result<(), String> {
    let tx = vd::sender(&state)?;
    tauri::async_runtime::spawn_blocking(move || vd::set(tx, param_id, x, y, value))
        .await
        .map_err(|_| vd::CONTROL_WORKER_GONE.to_string())?
}

#[tauri::command]
async fn vd_get(
    state: State<'_, vd::VdState>,
    param_id: u32,
    x: i64,
    y: i64,
) -> Result<i64, String> {
    let tx = vd::sender(&state)?;
    tauri::async_runtime::spawn_blocking(move || vd::get(tx, param_id, x, y))
        .await
        .map_err(|_| vd::CONTROL_WORKER_GONE.to_string())?
}

// String-valued parameters (e.g. CH SETTING names) the numeric vd_set/vd_get
// cannot carry: the broker stores their current_value as a JSON string.
#[tauri::command]
async fn vd_set_str(
    state: State<'_, vd::VdState>,
    param_id: u32,
    x: i64,
    y: i64,
    value: String,
) -> Result<(), String> {
    let tx = vd::sender(&state)?;
    tauri::async_runtime::spawn_blocking(move || vd::set_str(tx, param_id, x, y, value))
        .await
        .map_err(|_| vd::CONTROL_WORKER_GONE.to_string())?
}

#[tauri::command]
async fn vd_get_str(
    state: State<'_, vd::VdState>,
    param_id: u32,
    x: i64,
    y: i64,
) -> Result<String, String> {
    let tx = vd::sender(&state)?;
    tauri::async_runtime::spawn_blocking(move || vd::get_str(tx, param_id, x, y))
        .await
        .map_err(|_| vd::CONTROL_WORKER_GONE.to_string())?
}

// Subscribe to live level meters: the worker registers each (meter_id, x) with
// the broker, and the readings go to the session's outbox as runs for `handler`,
// the number the page gave the subscription; the page fetches them with
// vd_notifications. Replaces any prior subscription. Registration is per-address,
// so this waits on the worker like set/get do — the reply tells the caller whether
// the stream actually started.
#[tauri::command]
async fn vd_meters_subscribe(
    state: State<'_, vd::VdState>,
    addrs: Vec<(u32, i64)>,
    handler: u64,
) -> Result<(), String> {
    let tx = vd::sender(&state)?;
    tauri::async_runtime::spawn_blocking(move || vd::meters_subscribe(tx, addrs, handler))
        .await
        .map_err(|_| vd::CONTROL_WORKER_GONE.to_string())?
}

#[tauri::command]
fn vd_meters_unsubscribe(state: State<vd::VdState>) -> Result<(), String> {
    let tx = vd::sender(&state)?;
    vd::meters_unsubscribe(tx)
}

// Subscribe to device-side parameter changes: the worker registers each
// (param_id, x, y) with the broker, and the `notify` frames go to the session's
// outbox as runs for `handler`, so edits made on the device follow into the UI.
// Replaces any prior subscription. Waits on the worker, like the meter subscription.
#[tauri::command]
async fn vd_params_subscribe(
    state: State<'_, vd::VdState>,
    addrs: Vec<(u32, i64, i64)>,
    handler: u64,
) -> Result<(), String> {
    let tx = vd::sender(&state)?;
    tauri::async_runtime::spawn_blocking(move || vd::params_subscribe(tx, addrs, handler))
        .await
        .map_err(|_| vd::CONTROL_WORKER_GONE.to_string())?
}

#[tauri::command]
fn vd_params_unsubscribe(state: State<vd::VdState>) -> Result<(), String> {
    let tx = vd::sender(&state)?;
    vd::params_unsubscribe(tx)
}

/// Register the dev build's parameter watch (`ui/param-watch.ts`) on the held-open
/// connection: a subscription of its own beside the live-sync one, so the addresses it
/// watches never enter the set the follow layer reads. Refused in a release binary,
/// the same `dev_build` gate the MIDI trace has.
#[tauri::command]
async fn vd_probe_subscribe(
    state: State<'_, vd::VdState>,
    addrs: Vec<(u32, i64, i64)>,
    handler: u64,
) -> Result<(), String> {
    if !dev_build() {
        return Err("not-available: the parameter watch is a dev build's diagnostic".into());
    }
    let tx = vd::sender(&state)?;
    tauri::async_runtime::spawn_blocking(move || vd::probe_subscribe(tx, addrs, handler))
        .await
        .map_err(|_| vd::CONTROL_WORKER_GONE.to_string())?
}

// The notifications of the connection of generation `epoch` the page has not
// fetched, in the order the shell received them: waits up to a second for one, and
// answers an empty list when none came, or null once that connection is over. The
// page keeps one fetch outstanding at a time and numbers them from 0 on each
// connection; asking for `seq` acknowledges the answer to `seq - 1`, and a resend of a
// number is answered with that number's answer (`vd::Outbox`). A fetch that fails is a
// rejection the page sees.
#[tauri::command]
async fn vd_notifications(
    state: State<'_, vd::VdState>,
    epoch: u64,
    seq: u64,
) -> Result<Option<Vec<vd::Run>>, String> {
    let Some(outbox) = vd::outbox(&state, epoch) else {
        return Ok(None);
    };
    tauri::async_runtime::spawn_blocking(move || {
        outbox.take(seq, std::time::Duration::from_secs(1))
    })
    .await
    .map_err(|_| vd::CONTROL_WORKER_GONE.to_string())?
}

// The control package's requests (`vd::package`, src/core/package-transport.ts), on the
// connection of generation `epoch` and no other: one request of the page's operation owner
// `operation` under `ticket`, answered with its K34 record — and, for a write the unit's Console
// Lock held, the fetch that carries the announcement. A result that reached the unit keeps the
// connection's wire slot until `vd_package_adopt`. A request for a connection that is not the one
// installed is refused unsent; a method the transport does not have is a binding fault and
// rejects, as does a request on a ticket the page has finished with (`vd::package::FINISHED`),
// which sends nothing. `ticket_floor` is the oldest ticket the page may still name: one it never
// settled below it is one it gave up, which ends the connection with its slot. `operation_floor` is
// the oldest owner the page has not finished: the shell keeps nothing below either floor.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn vd_package_request(
    state: State<'_, vd::VdState>,
    epoch: u64,
    operation: u64,
    ticket: String,
    ticket_floor: u64,
    operation_floor: u64,
    method: String,
    param_id: f64,
    x: String,
    y: String,
    value: Option<String>,
) -> Result<vd::package::Reply, String> {
    let named = vd::package::Method::named(&method)
        .ok_or_else(|| format!("invalid-input: no request method {method}"))?;
    let Some(link) = vd::package_link(&state, epoch) else {
        return Ok(vd::package::Reply::not_connected(named));
    };
    tauri::async_runtime::spawn_blocking(move || {
        link.request(
            operation,
            &ticket,
            ticket_floor,
            operation_floor,
            vd::package::Call {
                method: named,
                param_id,
                x: &x,
                y: &y,
                value: value.as_deref(),
            },
        )
    })
    .await
    .map_err(|_| vd::CONTROL_WORKER_GONE.to_string())?
}

// Stops the operation owner's unsent requests; idempotent, no reply. This command and the four
// after it carry the page's floors as a request does, so the shell keeps nothing below them
// whichever call the page makes last (`PackageLink::note_floors`).
#[tauri::command]
fn vd_package_cancel(
    state: State<vd::VdState>,
    epoch: u64,
    operation: u64,
    ticket_floor: u64,
    operation_floor: u64,
) {
    if let Some(link) = vd::package_link(&state, epoch) {
        link.note_floors(ticket_floor, operation_floor);
        link.cancel(operation);
    }
}

// The page's floors alone, sent to the connection the page follows whenever they move: an
// operation's own calls go to the connection it was made on, which may be gone, and the last of
// them may be lost, so the connection that is current hears of the floors this way too. False for
// a connection that is not the one installed: the page sends them again to the one it follows.
#[tauri::command]
fn vd_package_floors(
    state: State<vd::VdState>,
    epoch: u64,
    ticket_floor: u64,
    operation_floor: u64,
) -> bool {
    vd::package_link(&state, epoch).is_some_and(|link| {
        link.note_floors(ticket_floor, operation_floor);
        true
    })
}

// Releases the operation owner once its requests are consumed; no device I/O.
#[tauri::command]
fn vd_package_finish(
    state: State<vd::VdState>,
    epoch: u64,
    operation: u64,
    ticket_floor: u64,
    operation_floor: u64,
) {
    if let Some(link) = vd::package_link(&state, epoch) {
        link.note_floors(ticket_floor, operation_floor);
        link.finish(operation);
    }
}

// Releases the wire slot of `ticket`'s result once the page has validated its record. False
// for a ticket with no completed result, or one already adopted or ended — and for a connection
// that is not the one installed, whose end took every slot it had.
#[tauri::command]
fn vd_package_adopt(
    state: State<vd::VdState>,
    epoch: u64,
    ticket: String,
    ticket_floor: u64,
    operation_floor: u64,
) -> bool {
    vd::package_link(&state, epoch).is_some_and(|link| {
        link.note_floors(ticket_floor, operation_floor);
        link.adopt(&ticket)
    })
}

// The page could not adopt `ticket`'s result: a result still holding the wire slot ends the
// connection. False for an unknown ticket; true for a connection that is not the one installed,
// whose end already took every slot.
#[tauri::command]
async fn vd_package_fail_delivery(
    state: State<'_, vd::VdState>,
    epoch: u64,
    ticket: String,
    ticket_floor: u64,
    operation_floor: u64,
) -> Result<bool, String> {
    let Some(link) = vd::package_link(&state, epoch) else {
        return Ok(true);
    };
    link.note_floors(ticket_floor, operation_floor);
    tauri::async_runtime::spawn_blocking(move || link.fail_delivery(&ticket))
        .await
        .map_err(|_| vd::CONTROL_WORKER_GONE.to_string())
}

// Ends the connection if, and only if, `ticket` still owns a wire slot; true otherwise as well.
#[tauri::command]
async fn vd_package_terminate(
    state: State<'_, vd::VdState>,
    epoch: u64,
    ticket: String,
    ticket_floor: u64,
    operation_floor: u64,
) -> Result<bool, String> {
    let Some(link) = vd::package_link(&state, epoch) else {
        return Ok(true);
    };
    link.note_floors(ticket_floor, operation_floor);
    tauri::async_runtime::spawn_blocking(move || link.terminate(&ticket))
        .await
        .map_err(|_| vd::CONTROL_WORKER_GONE.to_string())
}

// Watch the held-open live connection: the worker pushes a single LinkEvent
// through the channel if the broker link drops while idle, so the UI can drop a
// live session instead of silently freezing. Fire-and-forget; the channel dies
// with the worker on disconnect.
#[tauri::command]
fn vd_watch_link(
    state: State<vd::VdState>,
    channel: tauri::ipc::Channel<vd::LinkEvent>,
) -> Result<(), String> {
    let tx = vd::sender(&state)?;
    vd::watch_link(tx, channel)
}

// Disconnect only signals the worker to shut down (no reply wait), so it stays
// synchronous.
#[tauri::command]
fn vd_disconnect(state: State<vd::VdState>, epoch: u64) {
    vd::disconnect(&state, epoch);
}

/// What the app's own exit does at `RunEvent::Exit`, done ahead of an update install:
/// the window geometry and its scales go to disk, and the broker session is closed
/// (bounded, the same wait the exit takes). On Windows the updater ends the process
/// from inside its install command, where no `RunEvent::Exit` follows. Async, so the
/// bounded wait runs off the main thread the window reads are answered on.
#[tauri::command]
async fn prepare_for_exit(app: tauri::AppHandle) {
    use tauri::Manager;
    #[cfg(desktop)]
    {
        use tauri_plugin_window_state::AppHandleExt;
        let _ = app.save_window_state(WINDOW_STATE_FLAGS);
        save_window_scales(&app);
    }
    vd::shutdown_blocking(&app.state::<vd::VdState>());
}

// External MIDI control: the frontend maps incoming MIDI messages onto console
// controls and sends feedback back to the controller. All calls are local OS-API
// round-trips (no broker / network), so they stay synchronous — see midi.rs.
#[tauri::command]
fn midi_list_inputs() -> Result<Vec<String>, String> {
    midi::list_inputs()
}

#[tauri::command]
fn midi_list_outputs() -> Result<Vec<String>, String> {
    midi::list_outputs()
}

/// Which ports are open right now (input, output) — what the frontend checks its
/// own idea of the chosen ports against on every refresh.
#[tauri::command]
fn midi_open_ports(state: State<midi::MidiState>) -> (Option<String>, Option<String>) {
    midi::open_ports(&state)
}

#[tauri::command]
fn midi_open_input(
    webview: tauri::Webview,
    state: State<midi::MidiState>,
    port: String,
    channel: tauri::ipc::Channel<Vec<midi::MidiMessage>>,
) -> Result<(), String> {
    midi::open_input(&state, webview.label(), port, channel)
}

#[tauri::command]
fn midi_close_input(webview: tauri::Webview, state: State<midi::MidiState>) {
    midi::close_input(&state, webview.label());
}

#[tauri::command]
fn midi_open_output(
    webview: tauri::Webview,
    state: State<midi::MidiState>,
    port: String,
) -> Result<(), String> {
    midi::open_output(&state, webview.label(), port)
}

#[tauri::command]
fn midi_close_output(webview: tauri::Webview, state: State<midi::MidiState>) {
    midi::close_output(&state, webview.label());
}

#[tauri::command]
fn midi_send(state: State<midi::MidiState>, bytes: Vec<u8>) -> Result<(), String> {
    midi::send(&state, bytes)
}

// Take or release the idle-sleep hold (Preferences > Computer sleep). A local OS
// call with no round-trip, so it stays synchronous like the MIDI bridge.
#[tauri::command]
fn set_keep_awake(
    webview: tauri::Webview,
    state: State<keepawake::KeepAwakeState>,
    on: bool,
) -> Result<(), String> {
    keepawake::set(&state, webview.label(), on)
}

// The macOS Edit menu's Undo / Redo, owned by the app instead of AppKit.
//
// Tauri installs a default macOS menu whenever the app sets none, and its Edit submenu
// carries PredefinedMenuItem::undo / ::redo. Those send the AppKit `undo:` selector,
// which never reaches the page: a click ran WebKit's own text-field undo — on the last
// edited field, even after focus had left it — while the plan's undo did nothing, and
// nothing was reported. Predefined items also cannot be enabled or disabled at runtime.
// So the pair is replaced by app-owned items: a click arrives as a menu event the
// frontend routes (ui/edit-menu.ts), and their enabled state and labels are pushed from
// there. macOS only — no other platform installs a menu.
#[cfg(target_os = "macos")]
struct EditMenu {
    undo: tauri::menu::MenuItem<tauri::Wry>,
    redo: tauri::menu::MenuItem<tauri::Wry>,
}

// The catch-all code for a menu update that the platform refused, written once here for
// the same reason file_io is (see the header).
#[cfg(target_os = "macos")]
fn menu_io(e: impl std::fmt::Display) -> String {
    format!("menu-io: {e}")
}

// Apply an update to both Edit menu items, or report that there is no menu to update.
// The two commands below differ only in the setter, so the state they share — the
// lookup, the error mapping, and the non-macOS no-op — lives here.
#[cfg(target_os = "macos")]
fn with_edit_menu<T>(
    app: &tauri::AppHandle,
    values: (T, T),
    set: impl Fn(&tauri::menu::MenuItem<tauri::Wry>, T) -> tauri::Result<()>,
) -> Result<(), String> {
    use tauri::Manager;
    let menu = app.try_state::<EditMenu>().ok_or("menu-absent")?;
    set(&menu.undo, values.0).map_err(menu_io)?;
    set(&menu.redo, values.1).map_err(menu_io)
}

/// Reflect the undo / redo depth onto the application menu. A no-op where there is no
/// menu (every platform but macOS), so the frontend calls it unconditionally.
#[tauri::command]
fn set_edit_menu_state(
    app: tauri::AppHandle,
    can_undo: bool,
    can_redo: bool,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    return with_edit_menu(&app, (can_undo, can_redo), |item, on| item.set_enabled(on));
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, can_undo, can_redo);
        Ok(())
    }
}

/// Set the menu items' labels. The menu is built before the frontend loads, so the
/// initial text is English like the rest of the default bar; this is how a language
/// switch reaches it.
#[tauri::command]
fn set_edit_menu_labels(app: tauri::AppHandle, undo: String, redo: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    return with_edit_menu(&app, (undo, redo), |item, text| item.set_text(text));
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, undo, redo);
        Ok(())
    }
}

// Swap the default Edit submenu's predefined Undo / Redo for app-owned items, keeping
// everything else in the bar. Located by the predefined items' own text rather than by
// position, so a Tauri upgrade that reorders the submenu is a miss rather than a
// mis-removal. A miss leaves the default menu untouched and says so: the app is still
// usable, with the divergence this replaces.
#[cfg(target_os = "macos")]
fn build_menu(handle: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, MenuItem};
    use tauri::Manager;

    let menu = Menu::default(handle)?;
    let Some(edit) = menu
        .items()?
        .iter()
        .filter_map(|kind| kind.as_submenu().cloned())
        .find(|sub| sub.text().map(|t| t == "Edit").unwrap_or(false))
    else {
        eprintln!("edit menu: no Edit submenu in the default menu; leaving it as built");
        return Ok(menu);
    };
    let items = edit.items()?;
    let position = items.iter().position(|kind| {
        kind.as_predefined_menuitem()
            .and_then(|item| item.text().ok())
            .map(|t| t == "Undo")
            .unwrap_or(false)
    });
    let Some(at) = position else {
        eprintln!("edit menu: no predefined Undo to replace; leaving it as built");
        return Ok(menu);
    };
    let redo_follows = items
        .get(at + 1)
        .and_then(|kind| kind.as_predefined_menuitem())
        .and_then(|item| item.text().ok())
        .map(|t| t == "Redo")
        .unwrap_or(false);
    if !redo_follows {
        eprintln!("edit menu: predefined Redo does not follow Undo; leaving it as built");
        return Ok(menu);
    }
    edit.remove_at(at)?;
    edit.remove_at(at)?;
    // The accelerators are shown, not claimed: the page receives the chord and the
    // menu's key equivalent never fires. They are set so the menu prints the shortcut
    // the operator actually uses.
    let undo = MenuItem::with_id(handle, EDIT_UNDO_ID, "Undo", false, Some("CmdOrCtrl+Z"))?;
    let redo = MenuItem::with_id(
        handle,
        EDIT_REDO_ID,
        "Redo",
        false,
        Some("Shift+CmdOrCtrl+Z"),
    )?;
    edit.insert(&undo, at)?;
    edit.insert(&redo, at + 1)?;
    handle.manage(EditMenu { undo, redo });
    Ok(menu)
}

// Shared with the frontend through the emitted event's payload.
#[cfg(target_os = "macos")]
const EDIT_UNDO_ID: &str = "edit-undo";
#[cfg(target_os = "macos")]
const EDIT_REDO_ID: &str = "edit-redo";
/// The event an Edit menu click is delivered on; the payload is the item id.
#[cfg(target_os = "macos")]
const EDIT_MENU_EVENT: &str = "menu://edit";

// No mobile entry point: this crate is desktop-only and cannot be built for one. `mod
// vd` and `mod midi` are unconditional while their contents are not — `vd::open` reaches
// `imp::worker`, which is `#[cfg(desktop)]`, and `midi.rs` uses `midir`, which is
// target-gated in Cargo.toml — so an android/ios build fails on unresolved names. The
// attribute promised a build that has never existed; gating the two modules instead
// would mean carrying a mobile arm nothing compiles or runs.
pub fn run() {
    let builder = tauri::Builder::default()
        // Ahead of every other plugin: a start that finds another instance running ends
        // in this plugin's setup, before the ones after it read or clear anything.
        .plugin(instance::plugin())
        .plugin(tauri_plugin_dialog::init())
        .manage(vd::VdState::default())
        .manage(midi::MidiState::default())
        .manage(midiwin::MidiUiState::default())
        .manage(keepawake::KeepAwakeState::default())
        .manage(fileaccess::FileAccess::default())
        // The MIDI window is a second view of the main window's state, not a second
        // app: it goes away with the main window, and its own closing has to reach
        // the main window so learn mode does not stay armed with nothing to show it.
        .on_window_event(|window, event| {
            use tauri::Manager;
            // A file dropped on the main window is one the operator chose: the page
            // hears the drop after this handler has run, and reads the paths it names.
            // The MIDI window has no file access, so a drop there grants nothing.
            if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
                if window.label() == MAIN_WINDOW {
                    let access = window.state::<fileaccess::FileAccess>();
                    for path in paths {
                        access.grant_read(path.clone());
                    }
                }
            }
            // The moment the window-state plugin captures this window's rectangle is
            // also the moment to capture the scale it was measured at — the window is
            // still alive here, which by `Destroyed` it is not.
            #[cfg(desktop)]
            if matches!(event, tauri::WindowEvent::CloseRequested { .. }) {
                capture_window_scale(window);
                // And put both on disk now. The plugin writes its file at
                // `RunEvent::Exit` and nowhere else, so anything that ends the process
                // without getting there — a `tauri dev` rebuild-restart among them —
                // loses every move since the last launch. `save_window_state` re-reads
                // the live windows before writing, so this does not depend on running
                // after the plugin's own handler for the same event.
                let app = window.app_handle();
                use tauri_plugin_window_state::AppHandleExt;
                let _ = app.save_window_state(WINDOW_STATE_FLAGS);
                save_window_scales(app);
            }
            if !matches!(event, tauri::WindowEvent::Destroyed) {
                return;
            }
            let app = window.app_handle();
            if window.label() == midiwin::MIDI_WINDOW {
                midiwin::notify_closed(app);
            } else if let Some(midi) = app.get_webview_window(midiwin::MIDI_WINDOW) {
                let _ = midi.close();
            }
        });

    // The updater/process plugins exist on desktop only; the frontend checks for
    // updates at startup and restarts the app once a new bundle is installed.
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init());

    // Where the operator left each window, in a deliberate order — `PluginStore` runs
    // setups in registration order, which is the whole mechanism: clear the files before
    // they are read, load them into the window-state plugin (which only saves; its own
    // restore is skipped for both windows), then place the main window from the saved
    // numbers in one pass (`restore_window`).
    #[cfg(desktop)]
    let builder = builder
        .manage(ClosedWindowScales::default())
        .plugin(reset_window_state_plugin())
        .plugin(window_state_plugin())
        .setup(|app| {
            fileaccess::reset_if_requested(app.handle());
            restore_main_window(app.handle());
            Ok(())
        });

    // The page that owned a device session is being replaced — a dev-server reload, a
    // webview recovering from a crash, the `--reset-storage` reload. Everything the
    // frontend holds is gone with it, INCLUDING the connection epoch that
    // `vd_disconnect` needs, so the session can never be named again from the page
    // side: it would outlive its owner as an open broker socket and an open MIDI port.
    //
    // Without this, after a dev reload the connect handshake still succeeds (device
    // list, sync_status, firmware) and then the broker answers NOT ONE parameter read,
    // for as long as the app is left running. The MIDI port restore fails the same way,
    // with `midi-port-not-found`.
    //
    // Native-side rather than a `pagehide` handler in the page: the IPC a dying page
    // posts is not guaranteed to leave before navigation tears the webview down, and a
    // teardown that only usually happens is the failure mode this exists to remove.
    // `Started` also fires for the first load of all, where both calls are no-ops.
    #[cfg(desktop)]
    let builder = builder.on_page_load(|webview, payload| {
        use tauri::webview::PageLoadEvent;
        use tauri::Manager;
        if payload.event() != PageLoadEvent::Started {
            return;
        }
        // Only what THIS page holds. Each hold records the webview that took it, so the
        // question "is this mine to end" is answered by the hold rather than by a rule
        // about which windows exist — the app has two, and it had already been bitten
        // once by the second one's load ending the first one's session and closing the
        // MIDI input it had restored. A third window inherits the right behaviour with
        // nothing to remember.
        let app = webview.app_handle();
        let label = webview.label();
        // Bumped first: a connect still in flight for the page being replaced is torn
        // down by its own install refusing, since this teardown has nothing to find.
        app.state::<vd::VdState>().note_page_load(label);
        vd::shutdown_owned_by(&app.state::<vd::VdState>(), label);
        midi::close_owned_by(&app.state::<midi::MidiState>(), label);
        // The idle-sleep hold belongs here for the same reason and is the least visible of
        // the three: the frontend takes it only while Live sync is up, so a reload during a
        // session would otherwise leave the machine awake for as long as the app runs, with
        // no page that knows the assertion exists. Nothing to salvage from a page that is
        // gone, and nothing to report to it.
        keepawake::release_owned_by(&app.state::<keepawake::KeepAwakeState>(), label);
        // And the MIDI window's always-on-top pin, which the main page takes while a
        // learn is armed. The window OUTLIVES this page, and the page that comes back
        // starts with learn off — so it never calls the release, and the panel stays
        // floating above every application for the rest of the run. Cleared from the
        // shell rather than from the new page for the same reason the three holds above
        // are: a page that is gone cannot release anything, and a page that never boots
        // (a crash, a failed reload) would not either.
        #[cfg(desktop)]
        if label == MAIN_WINDOW {
            let _ = midiwin::pin_midi_window(app.clone(), false);
        }
    });

    // App-owned Edit > Undo / Redo (see build_menu). The click is forwarded to the
    // frontend, which is the only side that knows what an undo means here.
    #[cfg(target_os = "macos")]
    let builder = builder.menu(build_menu).on_menu_event(|app, event| {
        use tauri::Emitter;
        let id = event.id().0.as_str();
        if id != EDIT_UNDO_ID && id != EDIT_REDO_ID {
            return;
        }
        // Addressed to the main window, not broadcast: the menu is application-wide,
        // but the plan and its history live in one window, and the MIDI window
        // listens on the same `Any` target — an undo delivered there would find no
        // history and, worse, would be one the operator could not see happen.
        //
        // The menu is a nicety, not a device operation: a failed emit leaves the
        // click undone, and there is nothing further to salvage.
        if let Err(e) = app.emit_to(MAIN_WINDOW, EDIT_MENU_EVENT, id) {
            eprintln!("edit menu: could not deliver {id}: {e}");
        }
    });

    builder
        .invoke_handler(tauri::generate_handler![
            read_text_file,
            read_binary_file,
            write_text_file,
            write_binary_file,
            fileaccess::pick_open_path,
            fileaccess::pick_save_path,
            fileaccess::recent_plans,
            fileaccess::remember_recent_plan,
            fileaccess::forget_recent_plan,
            fileaccess::trim_recent_plans,
            fileaccess::adopt_recent_plans,
            self_test_requested,
            prepare_modified_requested,
            launch_model_requested,
            reset_storage_requested,
            third_party_licenses,
            vd_connect,
            vd_set,
            vd_get,
            vd_set_str,
            vd_get_str,
            vd_meters_subscribe,
            vd_meters_unsubscribe,
            vd_params_subscribe,
            vd_params_unsubscribe,
            vd_probe_subscribe,
            vd_notifications,
            vd_package_request,
            vd_package_cancel,
            vd_package_finish,
            vd_package_adopt,
            vd_package_fail_delivery,
            vd_package_terminate,
            vd_package_floors,
            vd_watch_link,
            vd_disconnect,
            prepare_for_exit,
            vd_link_stats,
            append_link_log,
            append_midi_log,
            append_watch_log,
            app_build_kind,
            midi_list_inputs,
            midi_list_outputs,
            midi_open_ports,
            midi_open_input,
            midi_close_input,
            midi_open_output,
            midi_close_output,
            midi_send,
            midiwin::open_midi_window,
            midiwin::close_midi_window,
            midiwin::focus_midi_window,
            midiwin::pin_midi_window,
            midiwin::midi_window_open,
            midiwin::midi_ui_attach_main,
            midiwin::midi_ui_attach_window,
            midiwin::midi_ui_to_main,
            midiwin::midi_ui_to_window,
            set_keep_awake,
            set_edit_menu_state,
            set_edit_menu_labels
        ])
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        // Built and run in two steps for one reason: the broker session has to be
        // closed while the process is still alive. `on_page_load` covers a page being
        // replaced, but nothing covered the app itself going away — quitting with Live
        // sync up abandoned the session rather than closing it, leaving ~800
        // registrations installed and the socket dropped without a close handshake.
        // `shutdown_blocking` waits (bounded) for the unregisters and the close to
        // actually reach the wire, because "told to close" and "closed" are the same
        // thing only when something outlives the telling.
        .run(|app, event| {
            use tauri::Manager;
            if matches!(event, tauri::RunEvent::Exit) {
                // The one write of the scale file, beside the one write of the
                // rectangles the plugin makes on this same event. Both re-read the live
                // windows, so which of the two runs first cannot matter.
                #[cfg(desktop)]
                save_window_scales(app);
                // The broker session ALONE, unlike the page-load teardown above, which
                // also drops the MIDI ports and the sleep hold. Those two are reclaimed
                // by the OS when the process ends; this one is not — the unregisters and
                // the close handshake are in-band frames that have to reach the broker
                // while there is still a process to send them.
                vd::shutdown_blocking(&app.state::<vd::VdState>());
                // Last, once nothing above still writes: a restart starts the next
                // process from here on, while this one is still alive.
                app.state::<instance::InstanceLock>().release();
            }
        });
}

/// A test's scratch directory, removed when the value is dropped: at the end of the test,
/// or while a failing one unwinds, so a run leaves nothing in the temp directory.
#[cfg(test)]
mod scratch {
    use std::path::{Path, PathBuf};

    pub(crate) struct Scratch(PathBuf);

    impl Scratch {
        /// Takes `dir` over, first removing what a run killed before its cleanup left there.
        pub(crate) fn at(dir: PathBuf) -> Self {
            let _ = std::fs::remove_dir_all(&dir);
            Scratch(dir)
        }
    }

    impl std::ops::Deref for Scratch {
        type Target = Path;
        fn deref(&self) -> &Path {
            &self.0
        }
    }

    impl AsRef<Path> for Scratch {
        fn as_ref(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

#[cfg(test)]
mod tests {
    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|a| a.to_string()).collect()
    }

    #[test]
    fn a_launch_names_the_model_of_its_headless_run_in_either_form() {
        assert_eq!(
            super::launch_model(args(&["urx-router", "--self-test", "--model", "URX22"])),
            Some("URX22".into())
        );
        assert_eq!(
            super::launch_model(args(&["urx-router", "--model=URX44V", "--self-test"])),
            Some("URX44V".into())
        );
        assert_eq!(
            super::launch_model(args(&["urx-router", "--self-test"])),
            None
        );
        // A trailing --model named no unit: an empty id the page refuses, not the plan's model.
        assert_eq!(
            super::launch_model(args(&["urx-router", "--self-test", "--model"])),
            Some(String::new())
        );
    }

    thread_local! {
        /// How many times this thread flushed a file to the device (`sync_to_disk`), for the tests
        /// that pin it.
        pub(super) static SYNCS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    }

    // A mobile entry point and the gating of the desktop-only modules are one decision,
    // and no build this project makes can say so: an attribute compiled for a target
    // nothing here targets is invisible to `cargo test`, to CI and to both installers.
    // What was in the file was `#[cfg_attr(mobile, tauri::mobile_entry_point)]` beside
    // unconditional `mod vd;` / `mod midi;` whose CONTENTS are desktop-only — `vd::open`
    // reaches `imp::worker` (`#[cfg(desktop)]`) and `midi.rs` uses `midir` (target-gated
    // in Cargo.toml) — so the attribute named a build that fails on unresolved names.
    // The attribute went; this holds the pair, so re-adding one without the other is a
    // failure here rather than a discovery on someone's first mobile build.
    //
    // Read as text because that is the only reading available: a `#[cfg]` this target
    // does not satisfy leaves nothing to inspect at runtime. That puts this test IN the
    // file it reads, which is a trap it fell into twice while being written — the plain
    // search matched its own string literal, and then its own function name. So the
    // entry point is looked for among ATTRIBUTE LINES only, which is what it is; prose,
    // identifiers and literals cannot reach that set however they are spelled.
    //
    // Both directions hold. The attribute put back on its own fails this test; put back
    // WITH `#[cfg(desktop)]` on the two `mod` lines, the crate compiles and its tests
    // pass — `desktop` is true on this target, so that gate changes nothing about what
    // is built here.
    //
    // What the pin does NOT reach is the more useful half: its condition is necessary
    // and not sufficient. With those two `mod` lines behind a cfg that is false here
    // (`target_os = "android"` stands in for the mobile build), the crate fails to
    // compile, every error an E0433 on `vd` or `midi` — the command registrations, the
    // managed state and the window-event handlers all still name them, spread through
    // the file rather than gathered in `run()`. So a green run here is not "a mobile
    // build works"; it is the one half that can be stated in text.
    // Swapping the gate for a false cfg is how to get the rest of the list: the compiler
    // enumerates every site, which no text scan here could do without going stale.
    #[test]
    fn a_mobile_arm_would_require_the_desktop_only_modules_to_be_gated() {
        let code = include_str!("lib.rs")
            .lines()
            .filter(|l| !l.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n");
        let attrs = code
            .lines()
            .map(str::trim_start)
            .filter(|l| l.starts_with("#["))
            .collect::<Vec<_>>()
            .join("\n");

        // The gate check below looks for a formatted declaration, so a rename would let
        // it pass by finding nothing. Fail on the file shape instead.
        for m in ["vd", "midi"] {
            assert!(
                code.contains(&format!("mod {m};")),
                "this crate is expected to declare `mod {m};` — if it moved, this test moves with it"
            );
        }

        let declares_mobile = attrs.contains("mobile_entry_point");
        let gated = |m: &str| code.contains(&format!("#[cfg(desktop)]\nmod {m};"));
        assert!(
            !declares_mobile || (gated("vd") && gated("midi")),
            "a mobile entry point obliges `mod vd;` and `mod midi;` to be `#[cfg(desktop)]`, \
             or an android/ios build fails on unresolved names. Necessary, not sufficient — \
             see the comment for what else that build still needs and how to list it"
        );
    }

    // The main window's label is declared in tauri.conf.json and named again by the
    // capability file and by MAIN_WINDOW; nothing at runtime notices when one of the
    // three moves, because a capability that matches no window simply grants nothing
    // and a mismatched constant simply finds no window. A comment saying "keep these
    // in sync" would not fail a pull request; this does, and `cargo test` runs on one.
    #[test]
    fn the_main_windows_label_is_the_one_the_config_and_the_capability_name() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(
            conf["app"]["windows"][0]["label"].as_str(),
            Some(super::MAIN_WINDOW)
        );
        let cap: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        assert!(cap["windows"]
            .as_array()
            .unwrap()
            .iter()
            .any(|w| w.as_str() == Some(super::MAIN_WINDOW)));
    }

    // A one-shot launch action must survive a page reload without firing again. The
    // frontend asks on every page load; before this latch, `--self-test` re-ran a
    // destructive device sweep on each one, which in `tauri dev` means on each HMR
    // edit. argv[0] stands in for a flag that is actually present, so the test needs
    // no control over how the test binary was launched.
    use super::take_launch_action;
    use std::sync::atomic::{AtomicBool, Ordering};

    #[test]
    fn a_launch_action_is_consumed_by_its_first_caller() {
        let present = std::env::args().next().expect("argv[0]");
        static TAKEN: AtomicBool = AtomicBool::new(false);
        assert!(
            take_launch_action(&TAKEN, &present),
            "the first caller takes the action"
        );
        assert!(
            !take_launch_action(&TAKEN, &present),
            "a page reload does not re-arm it"
        );
    }

    /// A scratch directory of this test's own, absent when it is handed over and removed
    /// when the test ends. Named by pid AND thread id because the suite runs its tests in
    /// parallel threads of one process, so the pid alone is shared.
    fn scratch_dir(tag: &str) -> crate::scratch::Scratch {
        crate::scratch::Scratch::at(std::env::temp_dir().join(format!(
            "urx-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        )))
    }

    // The ledger is appended to for the life of the install, so its size is bounded by
    // rotation rather than by anyone remembering to clear it. Pinned because both
    // halves are easy to lose: a rotation that fires early throws away the history the
    // file exists for, and one that never fires is an unbounded file.
    #[test]
    fn the_ledger_rotates_only_once_it_is_full() {
        use super::rotate_log;
        let dir = scratch_dir("link-log");
        std::fs::create_dir_all(&dir).expect("temp dir");
        let path = dir.join("link-ledger.jsonl");
        let prev = dir.join("link-ledger.1.jsonl");

        std::fs::write(&path, b"first\n").expect("write");
        assert!(
            !rotate_log(&path, &prev, 64),
            "a file under the cap stays where it is"
        );
        assert!(!prev.exists(), "and no generation is made for it");

        assert!(rotate_log(&path, &prev, 6), "at the cap it rotates");
        assert!(
            !path.exists(),
            "the live file is gone, so the next append starts one"
        );
        assert_eq!(std::fs::read(&prev).expect("previous"), b"first\n");

        // A second rotation replaces the generation rather than accumulating them:
        // two files is the bound, whatever the install's age.
        std::fs::write(&path, b"second\n").expect("write");
        assert!(rotate_log(&path, &prev, 6));
        assert_eq!(std::fs::read(&prev).expect("previous"), b"second\n");
        assert_eq!(
            std::fs::read_dir(&dir).expect("dir").count(),
            1,
            "one live file and one generation, never a third"
        );
    }

    #[test]
    fn an_absent_flag_leaves_the_latch_alone() {
        static TAKEN: AtomicBool = AtomicBool::new(false);
        assert!(!take_launch_action(
            &TAKEN,
            "--not-a-flag-this-binary-was-given"
        ));
        assert!(
            !TAKEN.load(Ordering::SeqCst),
            "an unasked action stays available"
        );
    }

    // `{path}.tmp` was a name two writers to one destination both opened — a
    // double-fired save, or a dev build and an installed one exporting to the same
    // file — so the second truncated under the first and the later rename installed a
    // mixed body. It also destroyed a pre-existing operator file of that name.
    // A save that returns success has reached the device: the new contents before the rename that
    // installs them, and on Unix the directory entry the rename wrote. Both a new file and a
    // replaced one.
    #[test]
    fn an_atomic_write_flushes_the_file_and_its_directory() {
        let dir = scratch_dir("atomic-sync");
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("plan.json");
        let per_write = if cfg!(unix) { 2 } else { 1 };
        for contents in [&b"{}"[..], &b"{\"a\":1}"[..]] {
            let before = SYNCS.with(|n| n.get());
            super::write_atomic(target.to_str().unwrap(), contents, &["json"]).unwrap();
            assert_eq!(SYNCS.with(|n| n.get()) - before, per_write);
            assert_eq!(std::fs::read(&target).unwrap(), contents);
        }
    }

    // A folder the user may add to but not list: the save lands, and says so — new and replaced.
    #[cfg(target_os = "macos")]
    #[test]
    fn an_atomic_write_into_a_write_only_folder_succeeds() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch_dir("atomic-dropbox");
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("plan.json");
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o300)).unwrap();
        let results: Vec<_> = [&b"{}"[..], &b"{\"a\":1}"[..]]
            .into_iter()
            .map(|contents| super::write_atomic(target.to_str().unwrap(), contents, &["json"]))
            .collect();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(results, vec![Ok(()), Ok(())]);
        assert_eq!(std::fs::read(&target).unwrap(), b"{\"a\":1}");
    }

    #[test]
    fn an_atomic_write_leaves_a_sibling_named_tmp_alone() {
        let dir = scratch_dir("atomic");
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("plan.json");
        let decoy = dir.join("plan.json.tmp");
        std::fs::write(&decoy, b"the operator's own file").unwrap();

        super::write_atomic(target.to_str().unwrap(), b"{}", &["json"]).unwrap();

        assert_eq!(std::fs::read(&target).unwrap(), b"{}");
        assert_eq!(
            std::fs::read(&decoy).unwrap(),
            b"the operator's own file",
            "the fixed temp name destroyed this; a unique one cannot"
        );
        // …and nothing of ours is left behind.
        let strays: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n != "plan.json" && n != "plan.json.tmp")
            .collect();
        assert!(strays.is_empty(), "left behind: {strays:?}");
    }

    /// The names in `dir`, for asserting that a write left nothing of its own behind.
    fn names_in(dir: &std::path::Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    // A save over an existing file replaces its CONTENTS. A symlink chosen in the save
    // panel keeps naming the file it pointed at, and that file is the one that takes the
    // save — the temp beside it, so nothing is left in either directory.
    #[cfg(unix)]
    #[test]
    fn an_atomic_write_goes_through_a_symlink_to_the_file_it_names() {
        let dir = scratch_dir("atomic-link");
        let (here, there) = (dir.join("docs"), dir.join("synced"));
        std::fs::create_dir_all(&here).unwrap();
        std::fs::create_dir_all(&there).unwrap();
        let real = there.join("studio.json");
        std::fs::write(&real, b"old").unwrap();
        let link = here.join("studio.json");
        std::os::unix::fs::symlink(&real, &link).unwrap();

        super::write_atomic(link.to_str().unwrap(), b"new", &["json"]).unwrap();

        assert!(
            std::fs::symlink_metadata(&link)
                .unwrap()
                .file_type()
                .is_symlink(),
            "the link is still a link"
        );
        assert_eq!(
            std::fs::read(&real).unwrap(),
            b"new",
            "the file it names took the save"
        );
        assert_eq!(names_in(&here), vec!["studio.json"]);
        assert_eq!(names_in(&there), vec!["studio.json"]);
    }

    // The extension allowlist is asked of the file the write lands on as well as of the
    // name the dialog returned: a link named like a plan does not make the file it
    // points at one a plan save may overwrite.
    #[cfg(unix)]
    #[test]
    fn a_link_with_an_allowed_name_does_not_open_its_target_to_a_write() {
        let dir = scratch_dir("atomic-ext");
        std::fs::create_dir_all(&dir).unwrap();
        let real = dir.join("notes.txt");
        std::fs::write(&real, b"keep").unwrap();
        let link = dir.join("plan.json");
        std::os::unix::fs::symlink(&real, &link).unwrap();

        let e = super::write_atomic(link.to_str().unwrap(), b"{}", &["json"]).unwrap_err();

        assert!(e.starts_with("file-bad-extension"), "{e}");
        assert_eq!(std::fs::read(&real).unwrap(), b"keep");
        assert_eq!(names_in(&dir), vec!["notes.txt", "plan.json"]);
    }

    // A link that points at nothing yet is still the operator's choice of where the
    // save goes: the file it names is created there, through a chain of links and a
    // relative one, and the link stays a link rather than becoming the file.
    #[cfg(unix)]
    #[test]
    fn an_atomic_write_through_a_dangling_link_creates_the_file_it_names() {
        let dir = scratch_dir("atomic-dangling");
        let (here, there) = (dir.join("docs"), dir.join("synced"));
        std::fs::create_dir_all(&here).unwrap();
        std::fs::create_dir_all(&there).unwrap();
        let link = here.join("studio.json");
        let hop = there.join("studio.json");
        std::os::unix::fs::symlink("../synced/studio.json", &link).unwrap();
        std::os::unix::fs::symlink("final.json", &hop).unwrap();

        super::write_atomic(link.to_str().unwrap(), b"new", &["json"]).unwrap();

        for l in [&link, &hop] {
            assert!(
                std::fs::symlink_metadata(l)
                    .unwrap()
                    .file_type()
                    .is_symlink(),
                "{} is still a link",
                l.display()
            );
        }
        assert_eq!(std::fs::read(there.join("final.json")).unwrap(), b"new");
        assert_eq!(names_in(&here), vec!["studio.json"]);
        assert_eq!(names_in(&there), vec!["final.json", "studio.json"]);
    }

    // The allowlist is asked of the file a dangling link would create, as it is of one
    // that exists: a link named like a plan does not make a text file one to write.
    #[cfg(unix)]
    #[test]
    fn a_dangling_link_with_an_allowed_name_does_not_create_its_target() {
        let dir = scratch_dir("atomic-dangling-ext");
        std::fs::create_dir_all(&dir).unwrap();
        let link = dir.join("plan.json");
        std::os::unix::fs::symlink("notes.txt", &link).unwrap();

        let e = super::write_atomic(link.to_str().unwrap(), b"{}", &["json"]).unwrap_err();

        assert!(e.starts_with("file-bad-extension"), "{e}");
        assert_eq!(names_in(&dir), vec!["plan.json"]);
    }

    // A file other names share is replaced like any other: the name the save went to
    // gets the new file whole, and the other name keeps the old contents.
    #[test]
    fn a_hard_linked_file_is_replaced_under_the_name_saved_to() {
        let dir = scratch_dir("atomic-hard");
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("plan.json");
        let other = dir.join("backup.json");
        std::fs::write(&target, b"the old contents").unwrap();
        std::fs::hard_link(&target, &other).unwrap();

        super::write_atomic(target.to_str().unwrap(), b"new", &["json"]).unwrap();

        assert_eq!(std::fs::read(&target).unwrap(), b"new");
        assert_eq!(std::fs::read(&other).unwrap(), b"the old contents");
        assert_eq!(names_in(&dir), vec!["backup.json", "plan.json"]);
    }

    // A read asks the allowlist of the file it opens as well as of the name it was
    // handed: a link named like a plan or a settings file does not make the file it
    // points at one the command may read. The same link onto an allowed file reads it.
    #[cfg(unix)]
    #[test]
    fn a_read_asks_the_allowlist_of_the_file_a_link_names() {
        use tauri::async_runtime::block_on;
        let dir = scratch_dir("read-ext");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("notes.txt"), b"not a plan").unwrap();
        std::fs::write(dir.join("real.json"), b"{}").unwrap();
        let link = |name: &str, to: &str| -> String {
            let at = dir.join(name);
            std::os::unix::fs::symlink(to, &at).unwrap();
            at.to_str().unwrap().to_string()
        };

        let e = block_on(super::read_text(link("plan.json", "notes.txt"))).unwrap_err();
        assert!(e.starts_with("file-bad-extension"), "{e}");
        let e = match block_on(super::read_binary(link("backup.urxf", "notes.txt"))) {
            Ok(_) => panic!("a .txt file was read as a settings file"),
            Err(e) => e,
        };
        assert!(e.starts_with("file-bad-extension"), "{e}");

        assert_eq!(
            block_on(super::read_text(link("open.json", "real.json"))),
            Ok("{}".to_string())
        );
    }

    // Every temp name a write may use is taken: the save is refused with its own code,
    // and neither the destination nor any of the files holding those names is touched.
    #[test]
    fn a_write_with_every_temp_name_taken_is_refused_by_code() {
        let dir = scratch_dir("atomic-no-temp");
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("plan.json");
        std::fs::write(&target, b"old").unwrap();
        let real = std::fs::canonicalize(&target).unwrap();
        let taken: Vec<_> = (0..super::TEMP_NAMES)
            .map(|n| {
                let mut name = real.clone().into_os_string();
                name.push(format!(".{}.{n}.tmp", std::process::id()));
                std::path::PathBuf::from(name)
            })
            .collect();
        for t in &taken {
            std::fs::write(t, b"someone else's").unwrap();
        }

        let e = super::write_atomic(target.to_str().unwrap(), b"new", &["json"]).unwrap_err();

        assert_eq!(e, "file-no-temp");
        assert_eq!(std::fs::read(&target).unwrap(), b"old");
        for t in &taken {
            assert_eq!(std::fs::read(t).unwrap(), b"someone else's");
        }
        assert_eq!(names_in(&dir).len(), taken.len() + 1);
    }

    // The mode the operator gave the file survives the save, including one that does
    // not let the owner write it.
    #[cfg(unix)]
    #[test]
    fn an_atomic_write_keeps_the_replaced_files_mode() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch_dir("atomic-mode");
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("plan.json");
        std::fs::write(&target, b"old").unwrap();
        for mode in [0o600, 0o400] {
            std::fs::set_permissions(&target, std::fs::Permissions::from_mode(mode)).unwrap();

            super::write_atomic(target.to_str().unwrap(), b"new", &["json"]).unwrap();

            let after = std::fs::metadata(&target).unwrap().permissions().mode() & 0o7777;
            assert_eq!(after, mode, "{mode:o} became {after:o}");
            assert_eq!(std::fs::read(&target).unwrap(), b"new");
        }
        assert_eq!(names_in(&dir), vec!["plan.json"]);
    }

    // On macOS a Finder tag is an extended attribute and a sharing grant is an ACL entry;
    // both survive the save. The modification time is the save's own, not the replaced
    // file's — a copy of the file's whole metadata would carry that over too.
    #[cfg(target_os = "macos")]
    #[test]
    fn an_atomic_write_keeps_the_replaced_files_tags_and_acl_and_takes_a_new_mtime() {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch_dir("atomic-meta");
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("plan.json");
        std::fs::write(&target, b"old").unwrap();
        let c_target = CString::new(target.as_os_str().as_bytes()).unwrap();
        let tag = CString::new("com.apple.metadata:_kMDItemUserTags").unwrap();
        let value = b"Red";
        // SAFETY: NUL-terminated name and path, and a value buffer of the given length.
        let rc = unsafe {
            libc::setxattr(
                c_target.as_ptr(),
                tag.as_ptr(),
                value.as_ptr().cast(),
                value.len(),
                0,
                0,
            )
        };
        assert_eq!(rc, 0, "setxattr: {}", std::io::Error::last_os_error());
        let acl = |path: &std::path::Path| -> String {
            let out = std::process::Command::new("/bin/ls")
                .env("LC_ALL", "C")
                .arg("-le")
                .arg(path)
                .output()
                .unwrap();
            String::from_utf8_lossy(&out.stdout).into_owned()
        };
        let grant = "everyone allow readattr";
        let status = std::process::Command::new("/bin/chmod")
            .args(["+a", grant])
            .arg(&target)
            .status()
            .unwrap();
        assert!(status.success());
        assert!(acl(&target).contains(grant), "the fixture holds the grant");
        let old = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(946_684_800);
        std::fs::File::options()
            .write(true)
            .open(&target)
            .unwrap()
            .set_modified(old)
            .unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o400)).unwrap();

        super::write_atomic(target.to_str().unwrap(), b"new", &["json"]).unwrap();

        assert_eq!(std::fs::read(&target).unwrap(), b"new");
        let mut buf = [0u8; 16];
        // SAFETY: as above, with a buffer the call may fill up to its length.
        let n = unsafe {
            libc::getxattr(
                c_target.as_ptr(),
                tag.as_ptr(),
                buf.as_mut_ptr().cast(),
                buf.len(),
                0,
                0,
            )
        };
        assert_eq!(n, value.len() as isize, "the tag is gone");
        assert_eq!(&buf[..value.len()], value);
        assert!(acl(&target).contains(grant), "the ACL entry is gone");
        let meta = std::fs::metadata(&target).unwrap();
        assert_eq!(meta.permissions().mode() & 0o7777, 0o400);
        assert!(
            meta.modified().unwrap() > old + std::time::Duration::from_secs(86_400),
            "the save carried the replaced file's modification time"
        );
        assert_eq!(names_in(&dir), vec!["plan.json"]);
    }

    // The ledger reads an ABSENT session-end record as "nothing closed this session",
    // so a line carrying a newline writes several records in one call and can forge or
    // split exactly the evidence the file exists to keep.
    #[test]
    fn a_link_log_line_carrying_a_control_character_is_refused() {
        assert!(super::log_line_ok("{\"ok\":true}"));
        assert!(!super::log_line_ok("{\"a\":1}\n{\"end\":true}"));
        assert!(!super::log_line_ok("{\"a\":\"\u{7}\"}"));
    }

    // A batch is one caller's contiguous run of records, so what matters is that N lines
    // in are N lines out and that a later batch lands BEHIND an earlier one. The MIDI
    // trace flushes every 250 ms, so a truncating write would keep only the last quarter
    // second of a session and still leave a plausible-looking file.
    #[test]
    fn a_batch_lands_as_its_own_lines_behind_whatever_was_already_there() {
        let dir = scratch_dir("append");
        let batch =
            |lines: &[&str]| -> Vec<String> { lines.iter().map(|s| (*s).to_string()).collect() };
        let spec = |max: u64| super::LogSpec {
            stem: "midi-trace",
            max,
        };

        // The directory does not exist yet: the first append is what creates it.
        let path = super::append_lines(&dir, &spec(1 << 20), &batch(&["{\"a\":1}", "{\"a\":2}"]))
            .expect("first batch");
        assert_eq!(path, dir.join("midi-trace.jsonl"));
        super::append_lines(&dir, &spec(1 << 20), &batch(&["{\"a\":3}"])).expect("second batch");
        assert_eq!(
            std::fs::read_to_string(&path).expect("read"),
            "{\"a\":1}\n{\"a\":2}\n{\"a\":3}\n",
            "three records in order, one terminator each"
        );

        // Past the cap the live file starts again and the run so far is the generation —
        // the record is bounded without the batch that tripped it being the one lost.
        super::append_lines(&dir, &spec(8), &batch(&["{\"a\":4}"])).expect("after rotation");
        assert_eq!(std::fs::read_to_string(&path).expect("read"), "{\"a\":4}\n");
        assert_eq!(
            std::fs::read_to_string(dir.join("midi-trace.1.jsonl")).expect("generation"),
            "{\"a\":1}\n{\"a\":2}\n{\"a\":3}\n"
        );
    }

    // The app's ACL is three hand-kept lists — build.rs's command set, the handler in
    // `run`, and the capability files — and nothing at runtime notices when one moves:
    // a capability naming a command that does not exist grants nothing, and a command
    // absent from build.rs simply has no permission to be denied by. Which is how the
    // MIDI window came to reach every app command while its own capability said it
    // reached none.
    #[test]
    fn every_file_io_command_asks_for_its_grant_before_it_touches_the_disk() {
        // The grant check lives in the command, so a command that dropped it would still
        // pass every test of fileaccess.rs. Read each body from the source instead: the
        // check comes before the first disk access.
        let lib = include_str!("lib.rs");
        for (cmd, check, disk) in [
            ("read_text_file", "check_read(", "read_text(path)"),
            ("read_binary_file", "check_read(", "read_binary(path)"),
            ("write_text_file", "check_write(", "spawn_blocking("),
            ("write_binary_file", "check_write(", "spawn_blocking("),
        ] {
            let body = lib
                .split(&format!("async fn {cmd}("))
                .nth(1)
                .and_then(|s| s.split("\n}\n").next())
                .unwrap_or_else(|| panic!("the body of {cmd}"));
            let at_check = body.find(check);
            let at_disk = body.find(disk);
            assert!(
                matches!((at_check, at_disk), (Some(c), Some(d)) if c < d),
                "{cmd} must call {check}..) before {disk}"
            );
        }
    }

    #[test]
    fn every_app_command_is_declared_and_granted_to_the_window_that_may_call_it() {
        let build = include_str!("../build.rs");
        let lib = include_str!("lib.rs");
        let handler = lib
            .split("generate_handler![")
            .nth(1)
            .and_then(|s| s.split(']').next())
            .expect("the invoke handler list");
        let commands: Vec<String> = handler
            .split(',')
            .map(|s| s.trim().rsplit("::").next().unwrap_or_default().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        assert!(commands.len() > 30, "read {} commands", commands.len());

        let main: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        let granted: Vec<&str> = main["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        for cmd in &commands {
            assert!(
                build.contains(&format!("\"{cmd}\"")),
                "{cmd} is in the handler but not declared in build.rs, so no permission exists for it"
            );
            let perm = format!("allow-{}", cmd.replace('_', "-"));
            assert!(
                granted.contains(&perm.as_str()),
                "the main window is not granted {perm}"
            );
        }

        // …and the MIDI window is granted the relay pair, the devtools hotkey a debug
        // build injects into every webview, and nothing else. Its whole description
        // rests on this: it is a view of the main window's state. The list is compared
        // whole — a scoped entry by its identifier — so a core set added back fails here:
        // `core:default` carries the event emit the main window's listeners answer.
        let midi: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/midi-window.json")).unwrap();
        let mut midi_perms: Vec<&str> = midi["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| {
                v.as_str()
                    .or_else(|| v["identifier"].as_str())
                    .expect("a permission is a string or names an identifier")
            })
            .collect();
        midi_perms.sort_unstable();
        assert_eq!(
            midi_perms,
            vec![
                "allow-midi-ui-attach-window",
                "allow-midi-ui-to-main",
                "core:webview:allow-internal-toggle-devtools"
            ]
        );
    }
}
