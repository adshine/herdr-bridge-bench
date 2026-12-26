use std::{
    net::{IpAddr, Ipv4Addr},
    path::PathBuf,
};

use anyhow::Context;
use clap::Parser;
use rust_bridge::{AppState, serve, store::Store};
use tokio::{
    net::TcpListener,
    signal::unix::{SignalKind, signal},
};

/// Herdr Pocket core bridge.
#[derive(Parser)]
#[command(version)]
struct Args {
    /// Address to bind. Loopback by default because the default token is public.
    #[arg(long, default_value_t = IpAddr::V4(Ipv4Addr::LOCALHOST))]
    host: IpAddr,
    /// Port to listen on (0 picks a free port).
    #[arg(long, default_value_t = 18790)]
    port: u16,
    /// SQLite database file, created if missing.
    #[arg(long, default_value = "./bridge.sqlite")]
    db: PathBuf,
    /// Token required on `/v1/*` and `/ws`.
    #[arg(long, default_value = "bench-secret-token")]
    token: String,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args = Args::parse();
    anyhow::ensure!(!args.token.is_empty(), "--token must not be empty");

    let store = Store::open(&args.db)
        .with_context(|| format!("cannot open database {}", args.db.display()))?;
    let listener = TcpListener::bind((args.host, args.port))
        .await
        .with_context(|| format!("cannot listen on {}:{}", args.host, args.port))?;
    let mut terminate = signal(SignalKind::terminate())?;

    println!("rust-bridge listening on http://{}", listener.local_addr()?);
    serve(listener, AppState::new(store, args.token), async move {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = terminate.recv() => {}
        }
    })
    .await?;
    Ok(())
}
