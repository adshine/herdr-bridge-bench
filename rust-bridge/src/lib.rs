//! Herdr Pocket core bridge: panes and messages in SQLite, live events over WebSocket.

mod auth;
pub mod bench;
mod error;
pub mod events;
mod exec;
mod routes;
pub mod store;
mod ws;

use std::{
    future::Future,
    io,
    sync::{Arc, Mutex, PoisonError},
    time::Instant,
};

use axum::serve::ListenerExt;
use tokio::net::TcpListener;

use crate::{error::ApiError, events::EventBus, store::Store};

pub use crate::routes::router;

/// Shared state, cheap to clone into every request.
#[derive(Clone)]
pub struct AppState(Arc<Inner>);

struct Inner {
    store: Mutex<Store>,
    events: EventBus,
    token: String,
    started: Instant,
}

impl AppState {
    pub fn new(store: Store, token: impl Into<String>) -> Self {
        Self(Arc::new(Inner {
            store: Mutex::new(store),
            events: EventBus::new(),
            token: token.into(),
            started: Instant::now(),
        }))
    }

    /// Runs blocking SQLite work off the async threads, holding the store lock throughout.
    ///
    /// Publishing from inside `work` therefore gives subscribers events in commit order, and a
    /// caller that hangs up cannot leave a committed row without its event.
    async fn with_store<T, F>(&self, work: F) -> Result<T, ApiError>
    where
        T: Send + 'static,
        F: FnOnce(&Store, &EventBus) -> Result<T, ApiError> + Send + 'static,
    {
        let state = self.clone();
        tokio::task::spawn_blocking(move || {
            // Every store call is a single statement, so a panic cannot leave it half-updated.
            let store = state.0.store.lock().unwrap_or_else(PoisonError::into_inner);
            work(&store, &state.0.events)
        })
        .await
        .map_err(ApiError::internal)?
    }
}

/// Serves the bridge until `shutdown` resolves.
pub async fn serve(
    listener: TcpListener,
    state: AppState,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> io::Result<()> {
    // Without TCP_NODELAY small event frames can wait on the peer's delayed ACK.
    let listener = listener.tap_io(|stream| {
        if let Err(err) = stream.set_nodelay(true) {
            eprintln!("could not set TCP_NODELAY: {err}");
        }
    });
    axum::serve(listener, router(state))
        .with_graceful_shutdown(shutdown)
        .await
}
