//! X0 smoke check: connect to a running local MARS workbench host and list its Outposts.
//!
//! Usage: `cargo run --no-default-features --example host_smoke -- [connection.json]`.
//! Prints `task_id<TAB>status<TAB>title` per task. The token is never printed.

use std::path::PathBuf;

use mars_desktop::hostbridge::{default_connection_path, read_connection_file, HostClient};

fn fail(message: &str) -> ! {
    eprintln!("host_smoke: {message}");
    std::process::exit(1);
}

fn main() {
    let path = std::env::args_os().nth(1).map(PathBuf::from).unwrap_or_else(default_connection_path);
    let conn = match read_connection_file(&path) {
        Ok(c) => c,
        Err(e) => fail(&e),
    };
    let client = match HostClient::new(&conn) {
        Ok(c) => c,
        Err(e) => fail(&e),
    };
    let described = match client.describe() {
        Ok(d) => d,
        Err(e) => fail(&e),
    };
    let tasks = match client.list_tasks() {
        Ok(t) => t,
        Err(e) => fail(&e),
    };
    println!("host: {}\tproject: {}\toutposts: {}", described.workspace_label, described.scope_project_id, tasks.len());
    for t in tasks {
        println!("{}\t{}\t{}", t.task_id, t.status, t.title());
    }
}
