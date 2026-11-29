#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

mod auth;
mod http;
#[cfg(target_os = "macos")]
mod install;
#[cfg(target_os = "macos")]
mod server;
#[cfg(target_os = "macos")]
mod sessions;
#[cfg(target_os = "macos")]
mod stream;

#[cfg(target_os = "macos")]
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    std::process::exit(match args.first().map(String::as_str) {
        Some("install-model") => install::run_from_env(&args[1..]),
        _ => server::run_from_env(),
    });
}

#[cfg(not(target_os = "macos"))]
fn main() {
    eprintln!("mediflow-voice: la voce locale richiede macOS");
    std::process::exit(3);
}
