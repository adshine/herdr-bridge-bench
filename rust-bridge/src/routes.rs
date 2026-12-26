use axum::{
    Json, Router,
    extract::{
        Path, Query, State,
        rejection::{JsonRejection, QueryRejection},
    },
    http::StatusCode,
    middleware,
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    AppState, auth,
    error::ApiError,
    events::Event,
    exec::{self, ExecRequest},
    store::{NewPane, Role},
    ws,
};

const DEFAULT_LIMIT: u32 = 50;
const MAX_LIMIT: u32 = 1_000;
const NO_PANE: &str = "pane not found";

type Body<T> = Result<Json<T>, JsonRejection>;
type ApiResult<T> = Result<T, ApiError>;

pub fn router(state: AppState) -> Router {
    let v1 = Router::new()
        .route("/panes", get(list_panes).post(create_pane))
        .route("/panes/{id}/rename", post(rename_pane))
        .route("/panes/{id}/messages", get(list_messages).post(add_message))
        .route("/exec", post(run_exec))
        .fallback(no_route)
        .method_not_allowed_fallback(wrong_method)
        // `layer`, not `route_layer`: unknown /v1 paths need the token too.
        .layer(middleware::from_fn_with_state(
            state.clone(),
            auth::require_bearer,
        ));

    Router::new()
        .route("/health", get(health))
        .route("/ws", get(ws::upgrade))
        .nest("/v1", v1)
        .fallback(no_route)
        .method_not_allowed_fallback(wrong_method)
        .with_state(state)
}

async fn no_route() -> ApiError {
    ApiError::NotFound("no such route")
}

async fn wrong_method() -> ApiError {
    ApiError::Rejected(StatusCode::METHOD_NOT_ALLOWED, "method not allowed".into())
}

async fn health(State(state): State<AppState>) -> Json<Value> {
    let uptime_ms = state.0.started.elapsed().as_millis() as u64;
    Json(json!({ "ok": true, "engine": "rust", "uptime_ms": uptime_ms }))
}

async fn list_panes(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    let panes = state.with_store(|store, _| Ok(store.panes()?)).await?;
    Ok(Json(json!({ "ok": true, "panes": panes })))
}

async fn create_pane(
    State(state): State<AppState>,
    body: Body<NewPane>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let Json(new) = body?;
    if new.id.trim().is_empty() {
        return Err(ApiError::BadRequest("id must not be empty".into()));
    }
    let pane = state
        .with_store(move |store, events| {
            let pane = store
                .create_pane(&new)?
                .ok_or(ApiError::Conflict("pane already exists"))?;
            events.publish(&Event::PaneCreated { pane: &pane });
            Ok(pane)
        })
        .await?;
    Ok((
        StatusCode::CREATED,
        Json(json!({ "ok": true, "pane": pane })),
    ))
}

#[derive(Deserialize)]
struct Rename {
    title: String,
}

async fn rename_pane(
    State(state): State<AppState>,
    Path(id): Path<String>,
    body: Body<Rename>,
) -> ApiResult<Json<Value>> {
    let Json(Rename { title }) = body?;
    let pane = state
        .with_store(move |store, events| {
            let pane = store
                .rename_pane(&id, &title)?
                .ok_or(ApiError::NotFound(NO_PANE))?;
            events.publish(&Event::PaneRenamed {
                pane_id: &pane.id,
                title: &pane.title,
                updated_at: pane.updated_at,
            });
            Ok(pane)
        })
        .await?;
    Ok(Json(
        json!({ "ok": true, "paneId": pane.id, "title": pane.title }),
    ))
}

#[derive(Deserialize)]
struct NewMessage {
    role: Role,
    body: String,
}

async fn add_message(
    State(state): State<AppState>,
    Path(pane_id): Path<String>,
    body: Body<NewMessage>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let Json(new) = body?;
    let message_id = state
        .with_store(move |store, events| {
            let message = store
                .add_message(&pane_id, new.role, &new.body)?
                .ok_or(ApiError::NotFound(NO_PANE))?;
            events.publish(&Event::PaneMessage {
                pane_id: &message.pane_id,
                message: &message,
            });
            Ok(message.id)
        })
        .await?;
    Ok((
        StatusCode::CREATED,
        Json(json!({ "ok": true, "messageId": message_id })),
    ))
}

#[derive(Deserialize)]
struct Page {
    limit: Option<u32>,
}

async fn list_messages(
    State(state): State<AppState>,
    Path(pane_id): Path<String>,
    page: Result<Query<Page>, QueryRejection>,
) -> ApiResult<Json<Value>> {
    let Query(page) = page?;
    let limit = page.limit.unwrap_or(DEFAULT_LIMIT).min(MAX_LIMIT);
    let messages = state
        .with_store(move |store, _| {
            if !store.pane_exists(&pane_id)? {
                return Err(ApiError::NotFound(NO_PANE));
            }
            Ok(store.messages(&pane_id, limit)?)
        })
        .await?;
    Ok(Json(json!({ "ok": true, "messages": messages })))
}

async fn run_exec(
    State(state): State<AppState>,
    body: Body<ExecRequest>,
) -> ApiResult<Json<Value>> {
    let Json(request) = body?;
    let summary = exec::run(&request, &state.0.events).await?;
    Ok(Json(
        json!({ "ok": true, "lines": summary.lines, "bytes": summary.bytes }),
    ))
}
