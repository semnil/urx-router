// One running instance of the app per user.
//
// The installed app, `tauri dev` and a binary run straight from `target/` resolve the
// same data, config and log directories from the bundle identifier, and reach the same
// unit, Device Center and MIDI ports. So a start takes an exclusive lock on
// `instance.lock` in the app's data directory and holds it until the app exits. A start
// that does not get the lock says why and ends there, before a window, a webview or
// any other file of the app exists.
//
// The lock holds between builds that take it: an installed version from before it
// takes none, and a build with the lock starts beside that one.

use std::fs;
use std::path::Path;
use std::sync::Mutex;
use tauri::Runtime;

const LOCK_FILE: &str = "instance.lock";

/// The exit status of a start that did not get the lock.
const EXIT_REFUSED: i32 = 1;

/// Why a start did not get the lock.
#[derive(Debug)]
pub(crate) enum Refused {
    /// Another process holds it.
    Held,
    /// The data directory could not be resolved, or it or the lock file could not be
    /// made, opened or locked: what failed, and the system's error.
    Io(String),
}

/// The lock this process holds. Managed state, so it lives as long as the app does.
pub struct InstanceLock(Mutex<Option<fs::File>>);

impl InstanceLock {
    /// Give the lock up. The last step of the app's exit: a restart starts the next
    /// process before this one has ended, and that process has to find the lock free.
    pub fn release(&self) {
        self.0.lock().unwrap().take();
    }
}

/// Take the lock in `dir`, making the directory when it is missing. The lock is held
/// until the returned file is dropped, or the process ends.
pub(crate) fn acquire(dir: &Path) -> Result<fs::File, Refused> {
    let path = dir.join(LOCK_FILE);
    let io = |e: std::io::Error| Refused::Io(format!("{}: {e}", path.display()));
    fs::create_dir_all(dir).map_err(io)?;
    let file = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&path)
        .map_err(io)?;
    match file.try_lock() {
        Ok(()) => Ok(file),
        Err(fs::TryLockError::WouldBlock) => Err(Refused::Held),
        Err(fs::TryLockError::Error(e)) => Err(io(e)),
    }
}

/// What a refused start prints, and shows where it has a dialog.
fn refusal_text(name: &str, why: &Refused) -> String {
    match why {
        Refused::Held => format!("{name} is already running."),
        Refused::Io(e) => format!("{name} could not start: its instance lock was not taken ({e})."),
    }
}

/// A refused start, told to whoever started it. A dev binary is started from a
/// terminal, which has the line; the installed app has no terminal, so it shows a
/// dialog and waits for it to be dismissed.
fn tell(name: &str, why: &Refused) {
    let text = refusal_text(name, why);
    eprintln!("instance: {text}");
    if crate::dev_build() {
        return;
    }
    let text = match why {
        Refused::Held => format!("{text}\n{name} はすでに起動しています。"),
        Refused::Io(_) => format!("{text}\n{name} を起動できませんでした。"),
    };
    rfd::MessageDialog::new()
        .set_level(rfd::MessageLevel::Warning)
        .set_title(name)
        .set_description(text)
        .set_buttons(rfd::MessageButtons::Ok)
        .show();
}

/// Takes the lock, or ends the process. Registered ahead of every other plugin: plugin
/// setups run in registration order and the windows are made after all of them, so a
/// refused start has read and written nothing of the app's.
pub(crate) fn plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("urx-instance")
        .setup(|app, _api| {
            use tauri::Manager;
            let taken = crate::fileaccess::data_dir(app)
                .map_err(Refused::Io)
                .and_then(|dir| acquire(&dir));
            match taken {
                Ok(lock) => {
                    app.manage(InstanceLock(Mutex::new(Some(lock))));
                    Ok(())
                }
                Err(why) => {
                    tell(&app.package_info().name, &why);
                    std::process::exit(EXIT_REFUSED);
                }
            }
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("urx-instance-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn a_second_take_is_refused_while_the_first_is_held() {
        let dir = scratch("held");
        let first = acquire(&dir).expect("the first take gets the lock");
        assert!(matches!(acquire(&dir), Err(Refused::Held)));
        drop(first);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_lock_is_free_again_once_released() {
        let dir = scratch("released");
        let lock = InstanceLock(Mutex::new(Some(acquire(&dir).unwrap())));
        assert!(matches!(acquire(&dir), Err(Refused::Held)));
        lock.release();
        let next = acquire(&dir).expect("a start after the release gets the lock");
        // A second release has nothing left to give up.
        lock.release();
        assert!(matches!(acquire(&dir), Err(Refused::Held)));
        drop(next);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_data_directory_is_made_when_it_is_missing() {
        let dir = scratch("missing").join("nested");
        assert!(!dir.exists());
        let lock = acquire(&dir).expect("the directory is made");
        assert!(dir.join(LOCK_FILE).is_file());
        drop(lock);
        fs::remove_dir_all(dir.parent().unwrap()).unwrap();
    }

    #[test]
    fn a_lock_file_that_cannot_be_opened_is_not_read_as_another_instance() {
        let dir = scratch("unopenable");
        // A directory where the lock file belongs: the open fails, nothing holds a lock.
        fs::create_dir_all(dir.join(LOCK_FILE)).unwrap();
        match acquire(&dir) {
            Err(Refused::Io(e)) => assert!(e.contains(LOCK_FILE), "names the file: {e}"),
            other => panic!("expected an IO refusal, got {other:?}"),
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn each_refusal_names_its_own_cause() {
        assert_eq!(
            refusal_text("URX Router", &Refused::Held),
            "URX Router is already running."
        );
        let io = refusal_text("URX Router", &Refused::Io("denied".into()));
        assert!(io.contains("could not start") && io.contains("denied"));
        assert!(!io.contains("already running"));
    }
}
