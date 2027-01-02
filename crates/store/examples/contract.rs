//! Test-only stdio bridge for the frozen JavaScript Store contract.

use std::{
    collections::HashMap,
    io::{self, BufRead, Cursor, Read, Write},
    panic::{self, AssertUnwindSafe},
    path::Path,
    sync::{
        Mutex, MutexGuard,
        mpsc::{self, SyncSender},
    },
    thread,
};

use anyhow::Result;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use storybench_store::{Store, StyleUpload};

#[derive(Default)]
struct Driver {
    stores: Mutex<HashMap<u64, Store>>,
    callbacks: Mutex<Callbacks>,
    output: Mutex<()>,
}

#[derive(Default)]
struct Callbacks {
    closed: bool,
    pending: HashMap<u64, SyncSender<Value>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().expect("contract driver lock poisoned")
}

impl Driver {
    fn send(&self, message: &impl std::fmt::Display) {
        let _guard = lock(&self.output);
        let mut stdout = io::stdout().lock();
        writeln!(stdout, "{message}").expect("write contract response");
        stdout.flush().expect("flush contract response");
    }

    fn callback(&self, id: u64, event: Value) -> Result<Value> {
        let (send, receive) = mpsc::sync_channel(1);
        {
            let mut callbacks = lock(&self.callbacks);
            anyhow::ensure!(!callbacks.closed, "JavaScript fixture disconnected");
            assert!(callbacks.pending.insert(id, send).is_none());
        }
        self.send(&json!({"id": id, "event": event}));
        let response = receive.recv()?;
        if let Some(message) = response["error"].as_str() {
            anyhow::bail!("{message}");
        }
        Ok(response["value"].clone())
    }

    fn store(&self, request: &Value) -> Result<Store> {
        let handle = request["store"].as_u64().expect("Store handle");
        let mut stores = lock(&self.stores);
        if let Some(store) = stores.get(&handle) {
            return Ok(store.clone());
        }
        let store = Store::new(string(&request["root"]))?;
        stores.insert(handle, store.clone());
        Ok(store)
    }

    fn call(&self, id: u64, request: &Value) -> Result<Value> {
        let args = request["args"].as_array().expect("call arguments");
        let arg = |index| args.get(index).unwrap_or(&Value::Null);
        let text = |index| string(arg(index));
        let opt_text = |index| arg(index).as_str();
        let number = |index| arg(index).as_u64();
        let flag = |index| arg(index).as_bool().expect("boolean argument");
        let actor = |index| opt_text(index).unwrap_or("user");
        let stream = |index| RemoteRead {
            driver: self,
            id,
            index,
            chunk: Cursor::new(Vec::new()),
        };
        let method = string(&request["method"]);

        match method {
            "sharedScope" => {
                let (folder, project) =
                    storybench_store::shared_scope(Path::new(text(0)), text(1))?;
                return Ok(json!({"folder": folder, "projectId": project}));
            }
            "releaseInfo" => return Ok(json!(storybench_store::release_info(arg(0)))),
            "effectiveStyle" => return Ok(storybench_store::effective_style(arg(0), arg(1))),
            "planImport" => {
                let store = Store::new(text(0))?;
                return match number(2) {
                    Some(limit) => store.plan_import_with_limit(arg(1), limit.try_into()?),
                    None => store.plan_import(arg(1)),
                };
            }
            _ => {}
        }

        let store = self.store(request)?;
        let staged = || self.callback(id, json!({"kind": "staged"})).map(drop);
        match method {
            "open" => Ok(json!(store.root)),
            "close" => {
                store.close();
                Ok(Value::Null)
            }
            "list" => store.list(),
            "settings" => store.settings(),
            "configure" => store.configure(arg(0), actor(1), args.get(2)),
            "catalog" => store.catalog(opt_text(0).unwrap_or_default()),
            "search" => store.search(
                text(0),
                opt_text(1).unwrap_or_default(),
                opt_text(2).unwrap_or_default(),
            ),
            "create" => store.create(arg(0), actor(1)),
            "createOutput" => store.create_output_with(text(0), arg(1), actor(2), staged),
            "copyAsset" => store.copy_asset_with(text(0), text(1), number(2), actor(3), staged),
            "projectBrief" => store.project_brief(text(0), args.get(1), actor(2)),
            "renameProduction" => store.rename_production(text(0), arg(1)),
            "createSample" => store.create_sample(),
            "projectFolder" => Ok(json!(store.project_folder(text(0))?)),
            "get" => store.get(text(0)),
            "projectStorage" => store.project_storage(text(0), arg(1)),
            "retireProduction" => {
                store.retire_production(text(0), flag(1), number(2), &strings(arg(3)))
            }
            "retireProject" => store.retire_project(text(0), flag(1), number(2), &strings(arg(3))),
            "update" => store.update(text(0), arg(1), actor(2), number(3)),
            "address" => store.address(text(0), text(1), flag(2), actor(3), number(4)),
            "consumption" => store.consumption(text(0), text(1)),
            "updateRelease" => store.update_release(text(0), text(1), arg(2), number(3)),
            "updateReleases" => store.update_releases(text(0), number(1), arg(2)),
            "releaseList" => store.release_list(text(0), arg(1)),
            "editReleases" => store.edit_releases(text(0), number(1), arg(2)),
            "deliverable" => store.deliverable(text(0), text(1), arg(2), actor(3), number(4)),
            "release" => store.release(text(0), text(1), arg(2), actor(3), number(4)),
            "history" => store.history(text(0), number(1).unwrap_or_default()),
            "pin" => store.pin(text(0), text(1), flag(2), actor(3)),
            "path" => Ok(json!(store.path(text(0), text(1))?)),
            "addHtmlFolder" => {
                let files = strings(arg(1))
                    .into_iter()
                    .enumerate()
                    .map(|(index, name)| (name, stream(index)))
                    .collect();
                store.add_html_folder(text(0), files)
            }
            "addFile" => match opt_text(2) {
                Some(path) => store.add_local_file(text(0), arg(1), Path::new(path), actor(3)),
                None => store.add_file(text(0), arg(1), stream(0), actor(3)),
            },
            "importSource" => {
                let copy_only = arg(3).as_bool().unwrap_or_default();
                let after_copy = arg(4).as_bool().unwrap_or_default();
                if !copy_only && !after_copy {
                    return store.import_source(text(0), arg(1), actor(2), None);
                }
                store.import_source_with_options(
                    text(0),
                    arg(1),
                    actor(2),
                    None,
                    copy_only,
                    |path| {
                        if after_copy {
                            self.callback(id, json!({"kind": "afterCopy", "path": path}))?;
                        }
                        Ok(())
                    },
                )
            }
            "saveStyleProfile" => {
                let uploads = arg(2)
                    .as_array()
                    .expect("screenshot uploads")
                    .iter()
                    .map(|upload| {
                        Ok(StyleUpload {
                            field: string(&upload["field"]).to_owned(),
                            name: string(&upload["name"]).to_owned(),
                            bytes: STANDARD.decode(string(&upload["bytes"]))?,
                            ready: upload["ready"].as_bool().unwrap_or_default(),
                        })
                    })
                    .collect::<Result<_>>()?;
                store.save_style_profile(opt_text(0), arg(1), uploads)
            }
            "styleScreenshots" => store.style_screenshots(text(0), opt_text(1)),
            "reference" => store.reference(opt_text(0), text(1), arg(2), actor(3)),
            "referencePath" => Ok(json!(store.reference_path(opt_text(0), text(1))?)),
            "uploadReference" => store.upload_reference(opt_text(0), arg(1), stream(0)),
            "propose" => store.propose(opt_text(0), arg(1), opt_text(2).unwrap_or("agent")),
            "decide" => store.decide(opt_text(0), text(1), text(2)),
            "registerWork" => store.register_work(text(0), text(1)),
            "cleanup" => {
                let apply = arg(0).as_bool().unwrap_or_default();
                match opt_text(2) {
                    Some("disabled") => store.cleanup_with_purge(apply, opt_text(1), None),
                    Some("callback") => {
                        let mut purge = |ids: &[String]| {
                            self.callback(id, json!({"kind": "purge", "ids": ids}))?;
                            Ok(())
                        };
                        store.cleanup_with_purge(apply, opt_text(1), Some(&mut purge))
                    }
                    None => store.cleanup(apply, opt_text(1)),
                    other => panic!("unexpected purge mode: {other:?}"),
                }
            }
            other => panic!("unbound contract method: {other}"),
        }
    }

    fn run(&self, id: u64, request: &Value) {
        let outcome = panic::catch_unwind(AssertUnwindSafe(|| {
            clock::set(request["now"].as_i64());
            self.call(id, request)
        }));
        self.send(&match outcome {
            Ok(Ok(value)) if request["method"] == "catalog" => {
                // Use the same serialized titles as the native state response.
                let catalog = String::from_utf8(Store::catalog_json(&value)).expect("UTF-8 JSON");
                return self.send(&format_args!(r#"{{"id":{id},"value":{catalog}}}"#));
            }
            Ok(Ok(value)) => json!({"id": id, "value": value}),
            Ok(Err(error)) => {
                let errno = error.chain().find_map(|cause| {
                    cause
                        .downcast_ref::<io::Error>()
                        .and_then(io::Error::raw_os_error)
                });
                json!({"id": id, "error": {
                    "message": format!("{error:#}"),
                    "status": storybench_core::status(&error),
                    "errno": errno,
                }})
            }
            Err(_) => {
                json!({"id": id, "fatal": format!("driver panicked on {}", request["method"])})
            }
        });
    }
}

fn string(value: &Value) -> &str {
    value.as_str().expect("string argument")
}

fn strings(value: &Value) -> Vec<String> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .map(|element| string(element).to_owned())
        .collect()
}

struct RemoteRead<'a> {
    driver: &'a Driver,
    id: u64,
    index: usize,
    chunk: Cursor<Vec<u8>>,
}

impl Read for RemoteRead<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        let read = self.chunk.read(buf)?;
        if read > 0 {
            return Ok(read);
        }
        let value = self
            .driver
            .callback(self.id, json!({"kind": "read", "index": self.index}))
            .map_err(io::Error::other)?;
        let Some(chunk) = value.as_str() else {
            return Ok(0);
        };
        self.chunk = Cursor::new(STANDARD.decode(chunk).map_err(io::Error::other)?);
        self.chunk.read(buf)
    }
}

fn main() -> Result<()> {
    let driver = Driver::default();
    thread::scope(|scope| {
        for line in io::stdin().lock().lines() {
            let request: Value = serde_json::from_str(&line?)?;
            let id = request["id"].as_u64().expect("request ID");
            if let Some(reply) = request.get("reply") {
                if let Some(sender) = lock(&driver.callbacks).pending.remove(&id) {
                    let _ = sender.send(reply.clone());
                }
            } else {
                let driver = &driver;
                scope.spawn(move || driver.run(id, &request));
            }
        }
        // EOF can arrive when a JavaScript worker exits during a callback.
        let mut callbacks = lock(&driver.callbacks);
        callbacks.closed = true;
        callbacks.pending.clear();
        Ok(())
    })
}

#[cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
mod clock {
    use std::{cell::Cell, ptr};

    thread_local! {
        static NOW: Cell<Option<i64>> = const { Cell::new(None) };
    }

    pub fn set(now: Option<i64>) {
        NOW.set(now);
    }

    // Only this example links this symbol. Scope the fake wall time to the
    // request thread. Monotonic time and filesystem timestamps stay real.
    #[unsafe(no_mangle)]
    unsafe extern "C" fn clock_gettime(
        clock: libc::clockid_t,
        time: *mut libc::timespec,
    ) -> libc::c_int {
        if clock == libc::CLOCK_REALTIME
            && !time.is_null()
            && let Ok(Some(now)) = NOW.try_with(Cell::get)
        {
            // SAFETY: libc passes a writable timespec for this call.
            unsafe {
                ptr::write(
                    time,
                    libc::timespec {
                        tv_sec: now.div_euclid(1000),
                        tv_nsec: now.rem_euclid(1000) * 1_000_000,
                    },
                );
            }
            return 0;
        }
        // SAFETY: Forward unmodified libc arguments to the Linux syscall.
        unsafe { libc::syscall(libc::SYS_clock_gettime, clock, time) as libc::c_int }
    }
}

#[cfg(not(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
)))]
mod clock {
    pub fn set(now: Option<i64>) {
        assert!(now.is_none(), "frozen clock unavailable on this target");
    }
}
