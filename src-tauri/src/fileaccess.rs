// Which files the webview may hand the file IO commands, decided on this side.
//
// A path reaches `read_text_file` / `write_text_file` and the binary pair as a string
// the page sends. Taken on its own word, a script running in the page could name any
// file the process can reach with an allowed extension. So the shell remembers every
// path the operator chose itself — in a native dialog this module opens, by dropping a
// file on the main window, or as an entry of the recent-plans list this module keeps —
// and the IO commands refuse any other with `file-not-granted`. A read takes a path
// granted for reading or writing, or one on the recent list; a write takes only a path
// the save dialog returned in this run.
//
// The recent-plans list lives here, in `recent-plans.json` under the app's data
// directory, rather than in the page's localStorage: a list the page could write would
// be a grant the page could give itself. The page may add a path to it only once that
// path is granted, and drop or trim entries freely. The one list the page hands over
// whole is the one an earlier version kept in localStorage, taken at the page's first
// start on this version and never after (`adopt`).

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, Runtime, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

/// The refusal code for a path the operator did not choose (localized as
/// `error.shell.fileNotGranted`).
pub const NOT_GRANTED: &str = "file-not-granted";

/// The longest recent list the page may ask for. The Preferences choices stop at 16;
/// this only bounds what a page could make the file grow to.
const RECENT_LIMIT: usize = 64;

const RECENT_FILE: &str = "recent-plans.json";

/// The lock file every process using the data directory takes around a change to the list.
const LOCK_FILE: &str = "recent-plans.lock";

/// One row of the recent-plans list, in the shape the page renders.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentPlan {
    pub path: String,
    pub name: String,
    pub model_id: String,
}

#[derive(Default)]
struct Granted {
    read: HashSet<PathBuf>,
    write: HashSet<PathBuf>,
    /// Set once the page has asked for the list or handed one over this run: after
    /// that, `adopt` takes nothing, whatever the disk holds.
    adoption_closed: bool,
}

/// The paths this run may read and write. The recent list itself is not held here:
/// the installed app and a dev build share the data directory, and an installed
/// version from before the instance lock (`instance.rs`) runs beside a build that
/// takes it, so every question about the list is answered from the file as it stands,
/// and every change reads it, applies the change and writes it back under a lock
/// those processes share (`edit`).
#[derive(Default)]
pub struct FileAccess {
    inner: Mutex<Granted>,
}

impl FileAccess {
    fn lock(&self) -> std::sync::MutexGuard<'_, Granted> {
        // A panic while the lock was held leaves sets that are still sets.
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn grant_read(&self, path: PathBuf) {
        self.lock().read.insert(path);
    }

    pub fn grant_write(&self, path: PathBuf) {
        self.lock().write.insert(path);
    }

    /// Whether `path` was chosen by the operator this run, or is on the recent list as
    /// the file holds it now.
    pub fn may_read(&self, dir: Option<&Path>, path: &str) -> bool {
        let g = self.lock();
        let p = Path::new(path);
        if g.read.contains(p) || g.write.contains(p) {
            return true;
        }
        dir.map(load)
            .unwrap_or_default()
            .iter()
            .any(|e| e.path == path)
    }

    /// Whether the save dialog returned `path` this run.
    pub fn may_write(&self, path: &str) -> bool {
        self.lock().write.contains(Path::new(path))
    }

    #[cfg(test)]
    pub fn recent(&self, dir: Option<&Path>) -> Vec<RecentPlan> {
        dir.map(load).unwrap_or_default()
    }

    /// The list as the page asks for it at start-up. Asking closes the hand-over: this
    /// run's `adopt` takes nothing from here on, and a list file is written if there is
    /// none yet, so no later run takes one either. Without that file, a page that never
    /// had a list to hand over would leave `adopt` open, and any script in the page could
    /// grant itself a read of every `.json` path it named.
    pub fn list(&self, dir: Option<&Path>) -> Vec<RecentPlan> {
        self.lock().adoption_closed = true;
        let Some(dir) = dir else {
            return Vec::new();
        };
        let written = edit(dir, |current, exists| {
            Ok(if exists { None } else { Some(current.to_vec()) })
        });
        written.unwrap_or_else(|e| {
            eprintln!("recent plans: {e}");
            load(dir)
        })
    }

    /// Put `path` at the front of the recent list, at most `max` long. Refused for a
    /// path the operator did not choose.
    pub fn remember(
        &self,
        dir: &Path,
        path: &str,
        model_id: &str,
        max: usize,
    ) -> Result<Vec<RecentPlan>, String> {
        let g = self.lock();
        let p = Path::new(path);
        let chosen = g.read.contains(p) || g.write.contains(p);
        edit(dir, |current, _| {
            if !(chosen || current.iter().any(|e| e.path == path)) {
                return Err(NOT_GRANTED.to_string());
            }
            let entry = RecentPlan {
                path: path.to_string(),
                name: p
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| path.to_string()),
                model_id: model_id.to_string(),
            };
            let mut next = vec![entry];
            next.extend(current.iter().filter(|e| e.path != path).cloned());
            next.truncate(max.min(RECENT_LIMIT));
            Ok(Some(next))
        })
    }

    /// Drop `path` from the recent list.
    pub fn forget(&self, dir: &Path, path: &str) -> Result<Vec<RecentPlan>, String> {
        let _g = self.lock();
        edit(dir, |current, _| {
            Ok(Some(
                current.iter().filter(|e| e.path != path).cloned().collect(),
            ))
        })
    }

    /// Cut the recent list to `max` entries (0 clears it).
    pub fn trim(&self, dir: &Path, max: usize) -> Result<Vec<RecentPlan>, String> {
        let _g = self.lock();
        edit(dir, |current, _| {
            let mut next = current.to_vec();
            next.truncate(max.min(RECENT_LIMIT));
            Ok(Some(next))
        })
    }

    /// Take over the list an earlier version kept in the page's localStorage. Accepted
    /// once only: as the page's first request of the run, while no list file exists yet.
    /// After that the list is this module's, and an adoption answers the list as it
    /// stands. Entries that do not name a `.json` file are left out.
    pub fn adopt(&self, dir: &Path, entries: Vec<RecentPlan>) -> Result<Vec<RecentPlan>, String> {
        let mut g = self.lock();
        let closed = std::mem::replace(&mut g.adoption_closed, true);
        if closed {
            return Ok(load(dir));
        }
        edit(dir, |_, exists| {
            if exists {
                return Ok(None);
            }
            let mut seen = HashSet::new();
            Ok(Some(
                entries
                    .iter()
                    .filter(|e| super::check_extension(&e.path, &["json"]).is_ok())
                    .filter(|e| seen.insert(e.path.clone()))
                    .take(RECENT_LIMIT)
                    .cloned()
                    .collect(),
            ))
        })
    }
}

/// The recent list as the file holds it. A missing file is an empty list; so is one
/// that does not parse, which the next change rewrites. A write replaces the file whole
/// (`write_atomic`), so a read needs no lock to see one complete list.
fn load(dir: &Path) -> Vec<RecentPlan> {
    fs::read_to_string(dir.join(RECENT_FILE))
        .ok()
        .and_then(|s| serde_json::from_str::<Vec<RecentPlan>>(&s).ok())
        .unwrap_or_default()
}

/// One change to the recent list, made against the list on disk: under an exclusive
/// lock on `recent-plans.lock`, which every process using this data directory takes,
/// read the file, let `change` answer the next list (or `None` to keep it), write that
/// back, and release. A change one process completed is therefore the list the next
/// change in any process starts from. `change` is also told whether the file exists.
/// Answers the list as it stands afterwards; a failed write leaves the file as it was.
fn edit(
    dir: &Path,
    change: impl FnOnce(&[RecentPlan], bool) -> Result<Option<Vec<RecentPlan>>, String>,
) -> Result<Vec<RecentPlan>, String> {
    fs::create_dir_all(dir).map_err(|e| super::io_error(&e))?;
    let _lock = lock_list(dir)?;
    let exists = dir.join(RECENT_FILE).exists();
    let current = load(dir);
    let Some(next) = change(&current, exists)? else {
        return Ok(current);
    };
    let json = serde_json::to_vec(&next).map_err(super::file_io)?;
    let path = dir.join(RECENT_FILE);
    let path = path
        .to_str()
        .ok_or_else(|| super::file_io("the data directory's path is not UTF-8"))?;
    super::write_atomic(path, &json, &["json"])?;
    Ok(next)
}

/// The `--reset-storage` half this module owns: the recent list goes with the page's
/// localStorage and the window geometry. A missing file is the ordinary case.
#[cfg(desktop)]
pub fn reset_if_requested<R: Runtime>(app: &AppHandle<R>) {
    if !std::env::args().any(|a| a == super::RESET_STORAGE_FLAG) {
        return;
    }
    if let Ok(dir) = data_dir(app) {
        if let Err(e) = remove_list(&dir) {
            eprintln!("reset recent plans: {e}");
        }
    }
}

/// Delete the list file under the lock every change takes (`edit`), so a reset cannot
/// land between another process reading the list and writing it back — which would
/// put the cleared entries back. A missing directory or file is the ordinary case.
fn remove_list(dir: &Path) -> Result<(), String> {
    if !dir.exists() {
        return Ok(());
    }
    let _lock = lock_list(dir)?;
    match fs::remove_file(dir.join(RECENT_FILE)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(super::io_error(&e)),
        _ => Ok(()),
    }
}

/// The exclusive lock on `recent-plans.lock` every process using `dir` takes around a
/// change to the list. Released when the returned file is dropped.
fn lock_list(dir: &Path) -> Result<fs::File, String> {
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join(LOCK_FILE))
        .map_err(|e| super::io_error(&e))?;
    lock.lock().map_err(|e| super::io_error(&e))?;
    Ok(lock)
}

/// Where the recent list is kept.
pub fn data_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    app.path().app_data_dir().map_err(super::file_io)
}

/// A dialog path as the page will send it back: the plugin's own `simplified()` form
/// (no `\\?\` prefix on Windows), and refused when it is not UTF-8, since the page
/// could not hand it back unchanged.
fn chosen(path: tauri_plugin_dialog::FilePath) -> Result<PathBuf, String> {
    let path = path.simplified().into_path().map_err(super::file_io)?;
    if path.to_str().is_none() {
        return Err(super::file_io("the chosen path is not UTF-8"));
    }
    Ok(path)
}

/// The native open dialog, offering one file kind. The path the operator picks is
/// granted for reading.
#[tauri::command]
pub async fn pick_open_path(
    window: WebviewWindow,
    state: State<'_, FileAccess>,
    ext: String,
    label: String,
) -> Result<Option<String>, String> {
    let picked = tauri::async_runtime::spawn_blocking(move || {
        window
            .dialog()
            .file()
            .set_parent(&window)
            .add_filter(label, &[ext.as_str()])
            .blocking_pick_file()
    })
    .await
    .map_err(super::file_io)?;
    let Some(picked) = picked else {
        return Ok(None);
    };
    let path = chosen(picked)?;
    let answer = path.to_str().map(str::to_string);
    state.grant_read(path);
    Ok(answer)
}

/// The native save dialog, offering one file kind and starting at `default_name`. The
/// path the operator picks is granted for writing.
#[tauri::command]
pub async fn pick_save_path(
    window: WebviewWindow,
    state: State<'_, FileAccess>,
    default_name: String,
    ext: String,
    label: String,
) -> Result<Option<String>, String> {
    let picked = tauri::async_runtime::spawn_blocking(move || {
        window
            .dialog()
            .file()
            .set_parent(&window)
            .set_file_name(default_name)
            .add_filter(label, &[ext.as_str()])
            .blocking_save_file()
    })
    .await
    .map_err(super::file_io)?;
    let Some(picked) = picked else {
        return Ok(None);
    };
    let path = chosen(picked)?;
    let answer = path.to_str().map(str::to_string);
    state.grant_write(path);
    Ok(answer)
}

#[tauri::command]
pub fn recent_plans(app: AppHandle, state: State<'_, FileAccess>) -> Vec<RecentPlan> {
    state.list(data_dir(&app).ok().as_deref())
}

#[tauri::command]
pub fn remember_recent_plan(
    app: AppHandle,
    state: State<'_, FileAccess>,
    path: String,
    model_id: String,
    max: usize,
) -> Result<Vec<RecentPlan>, String> {
    state.remember(&data_dir(&app)?, &path, &model_id, max)
}

#[tauri::command]
pub fn forget_recent_plan(
    app: AppHandle,
    state: State<'_, FileAccess>,
    path: String,
) -> Result<Vec<RecentPlan>, String> {
    state.forget(&data_dir(&app)?, &path)
}

#[tauri::command]
pub fn trim_recent_plans(
    app: AppHandle,
    state: State<'_, FileAccess>,
    max: usize,
) -> Result<Vec<RecentPlan>, String> {
    state.trim(&data_dir(&app)?, max)
}

#[tauri::command]
pub fn adopt_recent_plans(
    app: AppHandle,
    state: State<'_, FileAccess>,
    entries: Vec<RecentPlan>,
) -> Result<Vec<RecentPlan>, String> {
    state.adopt(&data_dir(&app)?, entries)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A directory of its own for each test, removed when the test ends. The counter keeps
    /// two tests apart when they start within one tick of the clock, which on macOS is a
    /// microsecond.
    fn tmp() -> crate::scratch::Scratch {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let dir = crate::scratch::Scratch::at(std::env::temp_dir().join(format!(
            "urx-fileaccess-{}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        )));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// An entry as `remember` writes it: named after the file.
    fn named(path: &str) -> RecentPlan {
        RecentPlan {
            path: path.into(),
            name: Path::new(path)
                .file_name()
                .unwrap()
                .to_string_lossy()
                .into(),
            model_id: "URX44V".into(),
        }
    }

    fn entry(path: &str) -> RecentPlan {
        RecentPlan {
            path: path.into(),
            name: "x".into(),
            model_id: "URX44V".into(),
        }
    }

    #[test]
    fn a_path_nobody_chose_is_neither_readable_nor_writable() {
        let dir = tmp();
        let a = FileAccess::default();
        assert!(!a.may_read(Some(&dir), "/etc/hosts.json"));
        assert!(!a.may_write("/etc/hosts.json"));
    }

    #[test]
    fn an_opened_path_is_readable_and_not_writable() {
        let dir = tmp();
        let a = FileAccess::default();
        a.grant_read(PathBuf::from("/p/a.json"));
        assert!(a.may_read(Some(&dir), "/p/a.json"));
        assert!(!a.may_write("/p/a.json"));
        assert!(!a.may_read(Some(&dir), "/p/b.json"));
    }

    #[test]
    fn a_saved_path_is_writable_and_readable() {
        let dir = tmp();
        let a = FileAccess::default();
        a.grant_write(PathBuf::from("/p/a.json"));
        assert!(a.may_write("/p/a.json"));
        assert!(a.may_read(Some(&dir), "/p/a.json"));
    }

    #[test]
    fn the_recent_list_grants_a_read_in_a_later_run_and_no_write() {
        let dir = tmp();
        let first = FileAccess::default();
        first.grant_read(PathBuf::from("/p/a.json"));
        first.remember(&dir, "/p/a.json", "URX44V", 8).unwrap();
        let later = FileAccess::default();
        assert!(later.may_read(Some(&dir), "/p/a.json"));
        assert!(!later.may_write("/p/a.json"));
        assert_eq!(
            later.recent(Some(&dir)),
            vec![RecentPlan {
                path: "/p/a.json".into(),
                name: "a.json".into(),
                model_id: "URX44V".into()
            }]
        );
    }

    #[test]
    fn remembering_a_path_nobody_chose_is_refused_and_changes_nothing() {
        let dir = tmp();
        let a = FileAccess::default();
        assert_eq!(
            a.remember(&dir, "/p/a.json", "URX44V", 8),
            Err(NOT_GRANTED.to_string())
        );
        assert!(a.recent(Some(&dir)).is_empty());
        assert!(!dir.join(RECENT_FILE).exists());
    }

    #[test]
    fn remembering_moves_a_path_to_the_front_once_and_caps_the_list() {
        let dir = tmp();
        let a = FileAccess::default();
        for p in ["/p/1.json", "/p/2.json", "/p/3.json"] {
            a.grant_read(PathBuf::from(p));
            a.remember(&dir, p, "URX44V", 2).unwrap();
        }
        let paths = |l: Vec<RecentPlan>| l.into_iter().map(|e| e.path).collect::<Vec<_>>();
        assert_eq!(paths(a.recent(Some(&dir))), ["/p/3.json", "/p/2.json"]);
        assert_eq!(
            paths(a.remember(&dir, "/p/2.json", "URX22", 2).unwrap()),
            ["/p/2.json", "/p/3.json"]
        );
        assert_eq!(paths(a.forget(&dir, "/p/3.json").unwrap()), ["/p/2.json"]);
        assert!(a.trim(&dir, 0).unwrap().is_empty());
        assert!(!FileAccess::default().may_read(Some(&dir), "/p/2.json"));
    }

    #[test]
    fn the_cap_holds_for_any_max_the_page_sends() {
        let dir = tmp();
        let a = FileAccess::default();
        let many: Vec<_> = (0..100).map(|i| entry(&format!("/p/{i}.json"))).collect();
        assert_eq!(a.adopt(&dir, many).unwrap().len(), RECENT_LIMIT);
        a.grant_read(PathBuf::from("/p/new.json"));
        assert_eq!(
            a.remember(&dir, "/p/new.json", "URX44V", usize::MAX)
                .unwrap()
                .len(),
            RECENT_LIMIT
        );
    }

    #[test]
    fn adoption_happens_once_and_keeps_json_paths_only() {
        let dir = tmp();
        let a = FileAccess::default();
        let adopted = a
            .adopt(
                &dir,
                vec![entry("/p/a.json"), entry("/p/b.txt"), entry("/p/a.json")],
            )
            .unwrap();
        assert_eq!(adopted, vec![entry("/p/a.json")]);
        let again = FileAccess::default()
            .adopt(&dir, vec![entry("/p/c.json")])
            .unwrap();
        assert_eq!(again, vec![entry("/p/a.json")]);
    }

    #[test]
    fn asking_for_the_list_closes_the_hand_over_in_this_run_and_every_later_one() {
        let dir = tmp();
        let a = FileAccess::default();
        assert!(a.list(Some(&dir)).is_empty());
        assert!(dir.join(RECENT_FILE).exists());
        assert!(a
            .adopt(&dir, vec![entry("/etc/x.json")])
            .unwrap()
            .is_empty());
        assert!(!a.may_read(Some(&dir), "/etc/x.json"));
        let later = FileAccess::default();
        assert!(later
            .adopt(&dir, vec![entry("/etc/x.json")])
            .unwrap()
            .is_empty());
        assert!(!later.may_read(Some(&dir), "/etc/x.json"));
    }

    #[test]
    fn a_second_hand_over_in_one_run_takes_nothing_even_with_the_file_gone() {
        let dir = tmp();
        let a = FileAccess::default();
        a.adopt(&dir, vec![entry("/p/a.json")]).unwrap();
        fs::remove_file(dir.join(RECENT_FILE)).unwrap();
        assert!(a
            .adopt(&dir, vec![entry("/etc/x.json")])
            .unwrap()
            .is_empty());
        assert!(!dir.join(RECENT_FILE).exists());
        assert!(!a.may_read(Some(&dir), "/etc/x.json"));
    }

    // Two `FileAccess` values on one directory are two processes of the app sharing its
    // data directory: each change starts from what the other completed.

    #[test]
    fn a_path_another_process_remembered_survives_this_ones_change() {
        let dir = tmp();
        let (a, b) = (FileAccess::default(), FileAccess::default());
        a.grant_read(PathBuf::from("/p/y.json"));
        a.remember(&dir, "/p/y.json", "URX44V", 8).unwrap();
        assert_eq!(b.list(Some(&dir)), vec![named("/p/y.json")]);
        a.grant_write(PathBuf::from("/p/n.json"));
        a.remember(&dir, "/p/n.json", "URX44V", 8).unwrap();
        b.remember(&dir, "/p/y.json", "URX44V", 8).unwrap();
        assert_eq!(
            FileAccess::default().recent(Some(&dir)),
            vec![named("/p/y.json"), named("/p/n.json")]
        );
        b.trim(&dir, 1).unwrap();
        assert_eq!(b.recent(Some(&dir)), vec![named("/p/y.json")]);
        a.grant_read(PathBuf::from("/p/x.json"));
        a.remember(&dir, "/p/x.json", "URX44V", 8).unwrap();
        b.forget(&dir, "/p/y.json").unwrap();
        assert_eq!(a.recent(Some(&dir)), vec![named("/p/x.json")]);
    }

    #[test]
    fn a_list_another_process_cleared_stays_cleared_and_grants_no_read() {
        let dir = tmp();
        let (a, b) = (FileAccess::default(), FileAccess::default());
        a.grant_read(PathBuf::from("/p/x.json"));
        a.remember(&dir, "/p/x.json", "URX44V", 8).unwrap();
        a.grant_read(PathBuf::from("/p/y.json"));
        a.remember(&dir, "/p/y.json", "URX44V", 8).unwrap();
        assert!(b.may_read(Some(&dir), "/p/x.json"));
        a.trim(&dir, 0).unwrap();
        assert!(!b.may_read(Some(&dir), "/p/x.json"));
        assert_eq!(
            b.remember(&dir, "/p/x.json", "URX44V", 8),
            Err(NOT_GRANTED.to_string())
        );
        b.grant_read(PathBuf::from("/p/z.json"));
        b.remember(&dir, "/p/z.json", "URX44V", 8).unwrap();
        assert_eq!(a.recent(Some(&dir)), vec![named("/p/z.json")]);
    }

    #[test]
    fn a_reset_waits_for_a_change_another_process_holds_the_lock_for() {
        let dir = tmp();
        let a = FileAccess::default();
        a.grant_read(PathBuf::from("/p/z.json"));
        a.remember(&dir, "/p/z.json", "URX44V", 8).unwrap();
        let held = lock_list(&dir).unwrap();
        let reset = {
            let dir = dir.to_path_buf();
            std::thread::spawn(move || remove_list(&dir))
        };
        std::thread::sleep(std::time::Duration::from_millis(200));
        assert!(
            dir.join(RECENT_FILE).exists(),
            "the reset went ahead while another change held the lock"
        );
        drop(held);
        reset.join().unwrap().unwrap();
        assert!(!dir.join(RECENT_FILE).exists());
        assert!(!FileAccess::default().may_read(Some(&dir), "/p/z.json"));
    }

    #[test]
    fn a_reset_with_no_data_directory_is_nothing_to_do() {
        let scratch = tmp();
        let dir = scratch.join("never-made");
        assert_eq!(remove_list(&dir), Ok(()));
        assert!(!dir.exists());
    }

    #[test]
    fn changes_from_several_threads_at_once_are_all_kept() {
        let dir = tmp();
        let handles: Vec<_> = (0..8)
            .map(|i| {
                let dir = dir.to_path_buf();
                std::thread::spawn(move || {
                    let a = FileAccess::default();
                    let path = format!("/p/{i}.json");
                    a.grant_read(PathBuf::from(&path));
                    a.remember(&dir, &path, "URX44V", 16).unwrap();
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap();
        }
        assert_eq!(FileAccess::default().recent(Some(&dir)).len(), 8);
    }

    #[test]
    fn a_list_file_that_does_not_parse_reads_as_empty() {
        let dir = tmp();
        fs::write(dir.join(RECENT_FILE), "{ broken").unwrap();
        assert!(FileAccess::default().recent(Some(&dir)).is_empty());
    }
}
