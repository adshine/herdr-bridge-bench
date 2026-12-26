use std::fmt::Display;

use axum::{
    Json,
    extract::rejection::{JsonRejection, QueryRejection},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::json;

/// Every failure the API reports, rendered as `{"ok":false,"error":"..."}`.
#[derive(Debug)]
pub enum ApiError {
    Unauthorized,
    NotFound(&'static str),
    Conflict(&'static str),
    BadRequest(String),
    /// A body or query axum refused, with the status axum chose (400, 413, 415 or 422).
    Rejected(StatusCode, String),
    Timeout(&'static str),
    Internal(String),
}

impl ApiError {
    pub fn internal(err: impl Display) -> Self {
        Self::Internal(err.to_string())
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let (status, message) = match self {
            Self::Unauthorized => (StatusCode::UNAUTHORIZED, "unauthorized".into()),
            Self::NotFound(what) => (StatusCode::NOT_FOUND, what.into()),
            Self::Conflict(what) => (StatusCode::CONFLICT, what.into()),
            Self::BadRequest(why) => (StatusCode::BAD_REQUEST, why),
            Self::Rejected(status, why) => (status, why),
            Self::Timeout(what) => (StatusCode::GATEWAY_TIMEOUT, what.into()),
            Self::Internal(detail) => {
                // Details stay in the log: they can name local paths.
                eprintln!("internal error: {detail}");
                (StatusCode::INTERNAL_SERVER_ERROR, "internal error".into())
            }
        };
        (status, Json(json!({ "ok": false, "error": message }))).into_response()
    }
}

impl From<rusqlite::Error> for ApiError {
    fn from(err: rusqlite::Error) -> Self {
        Self::internal(err)
    }
}

impl From<JsonRejection> for ApiError {
    fn from(err: JsonRejection) -> Self {
        Self::Rejected(err.status(), err.body_text())
    }
}

impl From<QueryRejection> for ApiError {
    fn from(err: QueryRejection) -> Self {
        Self::Rejected(err.status(), err.body_text())
    }
}
