use axum::{
    extract::{Request, State},
    http::header::AUTHORIZATION,
    middleware::Next,
    response::Response,
};
use subtle::ConstantTimeEq;

use crate::{AppState, error::ApiError};

impl AppState {
    /// Compares in constant time so response timing does not leak the token.
    pub(crate) fn token_matches(&self, candidate: &str) -> bool {
        self.0.token.as_bytes().ct_eq(candidate.as_bytes()).into()
    }
}

fn bearer(header: &str) -> Option<&str> {
    let (scheme, token) = header.split_once(' ')?;
    scheme
        .eq_ignore_ascii_case("bearer")
        .then_some(token.trim())
}

/// Rejects requests without a valid `Authorization: Bearer` header.
pub(crate) async fn require_bearer(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Result<Response, ApiError> {
    let authorized = request
        .headers()
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(bearer)
        .is_some_and(|token| state.token_matches(token));
    if !authorized {
        return Err(ApiError::Unauthorized);
    }
    Ok(next.run(request).await)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;

    #[test]
    fn parses_bearer_headers() {
        assert_eq!(bearer("Bearer abc"), Some("abc"));
        assert_eq!(bearer("bearer abc"), Some("abc"));
        assert_eq!(bearer("Basic abc"), None);
        assert_eq!(bearer("abc"), None);
    }

    #[test]
    fn only_the_exact_token_matches() {
        let state = AppState::new(Store::open_in_memory().unwrap(), "secret");
        assert!(state.token_matches("secret"));
        for wrong in ["", "secre", "secret2", "SECRET"] {
            assert!(!state.token_matches(wrong), "{wrong:?}");
        }
    }
}
