use crate::server::models_directory;
use mediflow_local_voice::model::{self, Catalog, Download, InstallError, ModelStatus};
use serde_json::{Value, json};
use std::{
    io::{BufRead, Write},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

pub fn run_from_env(args: &[String]) -> i32 {
    let Some(directory) = models_directory() else {
        return emit(&mut std::io::stdout(), &failure("models-directory"), 2);
    };
    let catalog = Catalog::pinned(directory);
    let mut stdout = std::io::stdout();
    match args {
        [] => install(
            catalog,
            std::io::BufReader::new(std::io::stdin()),
            &mut stdout,
        ),
        [plan] if plan == "plan" => emit(&mut stdout, &plan_event(&catalog), 0),
        _ => emit(&mut stdout, &failure("usage"), 2),
    }
}

fn plan_event(catalog: &Catalog) -> Value {
    json!({
        "event": "plan",
        "status": status_name(catalog.quick_status()),
        "directory": catalog.directory,
        "total": catalog.total_size(),
        "source": model::source_host(&catalog.files),
        "hosts": model::DOWNLOAD_HOSTS,
        "files": catalog.files.iter().map(|f| json!({ "name": f.name, "size": f.size })).collect::<Vec<_>>(),
    })
}

fn status_name(status: ModelStatus) -> &'static str {
    match status {
        ModelStatus::Missing => "missing",
        ModelStatus::Invalid => "incomplete",
        ModelStatus::Verified => "ready",
    }
}

fn error_name(error: InstallError) -> &'static str {
    match error {
        InstallError::NetworkDisabled => "network-disabled",
        InstallError::Unreachable => "unreachable",
        InstallError::Interrupted => "interrupted",
        InstallError::Refused => "refused",
        InstallError::Write => "write",
        InstallError::HashMismatch => "hash-mismatch",
        InstallError::Cancelled => "cancelled",
    }
}

fn failure(reason: &str) -> Value {
    json!({ "event": "failed", "reason": reason })
}

fn emit(out: &mut impl Write, event: &Value, code: i32) -> i32 {
    if writeln!(out, "{event}").is_err() || out.flush().is_err() {
        return 1;
    }
    code
}

/// The standard input is the launcher's hold on the installation: a `cancel`
/// line or its end stops the download, which then removes its partial files.
fn install(catalog: Catalog, input: impl BufRead + Send + 'static, out: &mut impl Write) -> i32 {
    catalog.remove_partials();
    let download = Arc::new(Download::start(catalog));
    let stop = Arc::new(AtomicBool::new(false));
    {
        let (download, stop) = (download.clone(), stop.clone());
        std::thread::spawn(move || {
            let mut lines = input.lines();
            while let Some(Ok(line)) = lines.next() {
                if line.trim() == "cancel" {
                    break;
                }
            }
            stop.store(true, Ordering::SeqCst);
            download.cancel();
        });
    }
    let mut last = None;
    loop {
        if let Some(outcome) = download.outcome() {
            let (received, total) = download.progress();
            let event = match outcome {
                Ok(()) => {
                    json!({ "event": "done", "status": "ready", "received": received, "total": total })
                }
                Err(error) => {
                    json!({ "event": "failed", "reason": error_name(error), "received": received, "total": total })
                }
            };
            return emit(out, &event, if outcome.is_ok() { 0 } else { 1 });
        }
        let progress = download.progress();
        if last != Some(progress) {
            last = Some(progress);
            if emit(
                out,
                &json!({ "event": "progress", "received": progress.0, "total": progress.1 }),
                0,
            ) != 0
            {
                download.cancel();
            }
        }
        std::thread::sleep(Duration::from_millis(if stop.load(Ordering::SeqCst) {
            20
        } else {
            200
        }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mediflow_local_voice::model::{
        Transport,
        tests::{LoopbackServer, Reply, temp},
    };
    use std::io::Cursor;

    fn catalog(server: &LoopbackServer, name: &str, files: &[(&str, &[u8])]) -> Catalog {
        Catalog {
            directory: temp(name).join("modelli"),
            files: files
                .iter()
                .map(|(file, bytes)| server.file(file, bytes))
                .collect(),
            transport: Transport::LoopbackHttp,
            network_disabled: || false,
        }
    }

    fn events(out: &[u8]) -> Vec<Value> {
        String::from_utf8_lossy(out)
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    struct Held(std::sync::mpsc::Receiver<()>);
    impl std::io::Read for Held {
        fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
            let _ = self.0.recv();
            Ok(0)
        }
    }

    fn held() -> (std::sync::mpsc::Sender<()>, std::io::BufReader<Held>) {
        let (send, receive) = std::sync::mpsc::channel();
        (send, std::io::BufReader::new(Held(receive)))
    }

    #[test]
    fn plan_names_size_source_hosts_and_state_without_reaching_the_network() {
        let server = LoopbackServer::start();
        let catalog = catalog(&server, "piano", &[("a.bin", b"alfa"), ("b.bin", b"beta!")]);
        let plan = plan_event(&catalog);
        assert_eq!(plan["status"], "missing");
        assert_eq!(plan["total"], 9);
        assert_eq!(
            plan["source"],
            "127.0.0.1:".to_owned() + &server.port.to_string()
        );
        assert_eq!(plan["hosts"], json!(model::DOWNLOAD_HOSTS));
        assert_eq!(server.connections(), 0);
    }

    #[test]
    fn install_reports_progress_then_ready_and_a_repeat_downloads_nothing() {
        let server = LoopbackServer::start();
        let catalog = catalog(
            &server,
            "pronto",
            &[("a.bin", b"alfa"), ("b.bin", b"beta!")],
        );
        let directory = catalog.directory.clone();
        let (_keep, input) = held();
        let mut out = Vec::new();
        assert_eq!(install(catalog.clone(), input, &mut out), 0);
        let events = events(&out);
        assert_eq!(events.last().unwrap()["status"], "ready");
        assert!(events.iter().any(|e| e["event"] == "progress"));
        assert_eq!(std::fs::read(directory.join("a.bin")).unwrap(), b"alfa");
        assert_eq!(status_name(catalog.quick_status()), "ready");
        let before = server.connections();
        let (_keep, input) = held();
        let mut again = Vec::new();
        assert_eq!(install(catalog, input, &mut again), 0);
        assert_eq!(server.connections(), before);
    }

    #[test]
    fn a_wrong_fingerprint_is_refused_and_leaves_no_file() {
        let server = LoopbackServer::start();
        let catalog = catalog(&server, "impronta", &[("a.bin", b"alfa")]);
        server.set("/a.bin", vec![Reply::Serve(b"ALFA".to_vec())]);
        let (_keep, input) = held();
        let mut out = Vec::new();
        assert_eq!(install(catalog.clone(), input, &mut out), 1);
        assert_eq!(events(&out).last().unwrap()["reason"], "hash-mismatch");
        assert!(!catalog.directory.join("a.bin").exists());
        assert!(!catalog.directory.join("a.bin.parziale").exists());
    }

    #[test]
    fn cancel_on_the_input_stops_the_download_without_partial_files() {
        let server = LoopbackServer::start();
        let catalog = catalog(&server, "annulla", &[("a.bin", b"alfa")]);
        server.set("/a.bin", vec![Reply::Stall(b"al".to_vec())]);
        let mut out = Vec::new();
        assert_eq!(
            install(catalog.clone(), Cursor::new(b"cancel\n".to_vec()), &mut out),
            1
        );
        assert_eq!(events(&out).last().unwrap()["reason"], "cancelled");
        assert!(!catalog.directory.join("a.bin").exists());
        assert!(!catalog.directory.join("a.bin.parziale").exists());
    }
}
