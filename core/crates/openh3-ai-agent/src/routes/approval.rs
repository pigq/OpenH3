#![allow(clippy::disallowed_types)]
use crate::approval::{ApprovalError, UserApprovalService};
use axum::{
    Json, Router,
    extract::{Extension, Path, State},
    routing::{delete, get},
};
use openh3_api_types::{ApiResponse, SavedApprovalsResponse};
use openh3_auth::CurrentUser;
use openh3_common::ApiError;
use std::sync::Arc;

pub fn approval_routes(service: Arc<UserApprovalService>) -> Router {
    Router::new()
        .route("/api/approvals", get(list).delete(clear))
        .route("/api/approvals/{id}", delete(revoke))
        .route_layer(axum::middleware::from_fn(
            openh3_auth::middleware::require_user_interaction,
        ))
        .with_state(service)
}

async fn list(
    State(service): State<Arc<UserApprovalService>>,
    Extension(user): Extension<CurrentUser>,
) -> Result<Json<ApiResponse<SavedApprovalsResponse>>, ApiError> {
    let items = service.list_for_settings(&user.id).await.map_err(storage_error)?;
    Ok(Json(ApiResponse::ok(SavedApprovalsResponse { items })))
}

async fn revoke(
    State(service): State<Arc<UserApprovalService>>,
    Extension(user): Extension<CurrentUser>,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<()>>, ApiError> {
    if !service.revoke(&user.id, &id).await.map_err(storage_error)? {
        return Err(ApiError::NotFound("Approval".into()));
    }
    Ok(Json(ApiResponse::ok(())))
}

async fn clear(
    State(service): State<Arc<UserApprovalService>>,
    Extension(user): Extension<CurrentUser>,
) -> Result<Json<ApiResponse<()>>, ApiError> {
    service.clear(&user.id).await.map_err(storage_error)?;
    Ok(Json(ApiResponse::ok(())))
}

fn storage_error(error: ApprovalError) -> ApiError {
    tracing::error!(%error, "could not access user approvals");
    ApiError::Internal("Approval storage unavailable".into())
}
