use once_cell::sync::Lazy;
use std::collections::HashMap;
use std::convert::Infallible;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::SystemTime;
use tauri_plugin_tracing::tracing;
use urlencoding::decode;
use warp::http::StatusCode;
use warp::{Filter, Rejection, Reply};

static SUPPORTED_EXTENSIONS: &[&str] = &["png", "jpg", "jpeg", "webp", "gif", "bmp", "tiff"];

static PREVIEW_PATH_CACHE: Lazy<tokio::sync::RwLock<HashMap<String, PathBuf>>> =
    Lazy::new(|| tokio::sync::RwLock::new(HashMap::new()));

/// Longest side of generated card thumbnails, in pixels. Leaves headroom for zoomed crops.
const THUMB_MAX_SIDE: u32 = 1024;

/// A generated thumbnail: encoded bytes and their MIME type.
type Thumb = Arc<(Vec<u8>, &'static str)>;
/// Keyed by file path, size and modification time, so editing a preview invalidates its thumbnail.
type ThumbKey = (PathBuf, u64, Option<SystemTime>);

/// `None` means "serve the original" (already small, or could not be decoded).
static THUMB_CACHE: Lazy<tokio::sync::RwLock<HashMap<ThumbKey, Option<Thumb>>>> =
    Lazy::new(|| tokio::sync::RwLock::new(HashMap::new()));

static CACHE_HEADERS: Lazy<Vec<(&'static str, &'static str)>> = Lazy::new(|| {
    vec![
        ("Cache-Control", "public, max-age=3600"),
        ("X-Content-Type-Options", "nosniff"),
    ]
});

#[derive(serde::Serialize)]
struct ErrorResponse {
    status: &'static str,
    message: String,
}

impl ErrorResponse {
    fn new(message: String) -> Self {
        Self {
            status: "error",
            message,
        }
    }
}

#[derive(serde::Serialize)]
struct HealthResponse {
    status: &'static str,
    service: &'static str,
}

impl HealthResponse {
    fn new() -> Self {
        Self {
            status: "healthy",
            service: "wwmm-image-server",
        }
    }
}

async fn handle_rejection(err: Rejection) -> Result<impl Reply, Infallible> {
    let (code, message) = if err.is_not_found() {
        (StatusCode::NOT_FOUND, "Endpoint not found".to_string())
    } else if let Some(_) = err.find::<warp::filters::body::BodyDeserializeError>() {
        (StatusCode::BAD_REQUEST, "Invalid request body".to_string())
    } else {
        log::error!("Unhandled rejection: {:?}", err);
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Internal server error".to_string(),
        )
    };

    let error_response = ErrorResponse::new(message);
    let json = warp::reply::json(&error_response);
    Ok(warp::reply::with_status(json, code))
}

async fn handle_preview_image(subpath: String) -> Result<impl Reply, Rejection> {
    tracing::debug!("Preview image request for: {}", subpath);

    let decoded_path = decode(&subpath)
        .map(|cow_str| cow_str.into_owned())
        .unwrap_or_else(|_| String::from(""));

    // Check fast in-memory cache first to avoid redundant disk stat calls
    {
        let cached_file = {
            let cache = PREVIEW_PATH_CACHE.read().await;
            cache.get(&decoded_path).cloned()
        };
        if let Some(cached_file) = cached_file {
            if cached_file.is_file() {
                if let Ok(response) = serve_image_file(&cached_file).await {
                    return Ok(response);
                }
            } else {
                PREVIEW_PATH_CACHE.write().await.remove(&decoded_path);
            }
        }
    }

    let directory = Path::new(&decoded_path);

    if !directory.exists() {
        let error = ErrorResponse::new("Directory does not exist".to_string());
        return Ok(
            warp::reply::with_status(warp::reply::json(&error), StatusCode::NOT_FOUND)
                .into_response(),
        );
    }

    if !directory.is_dir() {
        let error = ErrorResponse::new("Path is not a directory".to_string());
        return Ok(
            warp::reply::with_status(warp::reply::json(&error), StatusCode::BAD_REQUEST)
                .into_response(),
        );
    }

    for ext in SUPPORTED_EXTENSIONS {
        let preview_file = directory.join(format!("preview.{}", ext));

        if preview_file.exists() && preview_file.is_file() {
            match serve_image_file(&preview_file).await {
                Ok(response) => {
                    PREVIEW_PATH_CACHE
                        .write()
                        .await
                        .insert(decoded_path, preview_file);
                    return Ok(response);
                }
                Err(e) => {
                    tracing::error!("Error serving file {:?}: {}", preview_file, e);
                    continue;
                }
            }
        }
    }

    let error = ErrorResponse::new(format!(
        "No preview file found in directory. Supported formats: {}",
        SUPPORTED_EXTENSIONS.join(", ")
    ));

    Ok(warp::reply::with_status(warp::reply::json(&error), StatusCode::NOT_FOUND).into_response())
}

fn error_reply(message: String, code: StatusCode) -> warp::reply::Response {
    warp::reply::with_status(warp::reply::json(&ErrorResponse::new(message)), code).into_response()
}

/// Resolves a preview request path to the preview image file inside that mod directory.
/// On failure, returns the error response to send back.
async fn resolve_preview_file(subpath: &str) -> Result<PathBuf, warp::reply::Response> {
    let decoded_path = decode(subpath)
        .map(|cow_str| cow_str.into_owned())
        .unwrap_or_else(|_| String::from(""));

    let cached_file = {
        let cache = PREVIEW_PATH_CACHE.read().await;
        cache.get(&decoded_path).cloned()
    };
    if let Some(cached_file) = cached_file {
        if cached_file.is_file() {
            return Ok(cached_file);
        }
        PREVIEW_PATH_CACHE.write().await.remove(&decoded_path);
    }

    let directory = Path::new(&decoded_path);

    if !directory.exists() {
        return Err(error_reply("Directory does not exist".to_string(), StatusCode::NOT_FOUND));
    }
    if !directory.is_dir() {
        return Err(error_reply("Path is not a directory".to_string(), StatusCode::BAD_REQUEST));
    }

    for ext in SUPPORTED_EXTENSIONS {
        let preview_file = directory.join(format!("preview.{}", ext));
        if preview_file.is_file() {
            PREVIEW_PATH_CACHE
                .write()
                .await
                .insert(decoded_path.clone(), preview_file.clone());
            return Ok(preview_file);
        }
    }

    Err(error_reply(
        format!(
            "No preview file found in directory. Supported formats: {}",
            SUPPORTED_EXTENSIONS.join(", ")
        ),
        StatusCode::NOT_FOUND,
    ))
}

/// Decodes `path` and downscales it to fit within THUMB_MAX_SIDE.
/// Returns `None` when the image is already small enough to serve as-is.
fn make_thumbnail(path: &Path) -> Result<Option<(Vec<u8>, &'static str)>, image::ImageError> {
    let img = image::ImageReader::open(path)?.with_guessed_format()?.decode()?;
    if img.width() <= THUMB_MAX_SIDE && img.height() <= THUMB_MAX_SIDE {
        return Ok(None);
    }

    let thumb = img.thumbnail(THUMB_MAX_SIDE, THUMB_MAX_SIDE);
    // Many PNG previews carry an alpha channel that is fully opaque; those can be JPEG.
    let has_transparency =
        thumb.color().has_alpha() && thumb.to_rgba8().pixels().any(|p| p.0[3] < 255);

    let mut buf = Vec::new();
    if has_transparency {
        thumb.write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Png)?;
        Ok(Some((buf, "image/png")))
    } else {
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, 85)
            .encode_image(&thumb.to_rgb8())?;
        Ok(Some((buf, "image/jpeg")))
    }
}

/// Serves a card-sized version of a mod's preview image. Each thumbnail is generated once per
/// file version and kept in memory. GIFs (to keep animation), images that are already small and
/// anything that fails to decode are served as the original file instead.
async fn handle_thumb_image(subpath: String) -> Result<warp::reply::Response, Rejection> {
    let preview_file = match resolve_preview_file(&subpath).await {
        Ok(path) => path,
        Err(response) => return Ok(response),
    };

    let is_gif = preview_file
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("gif"))
        .unwrap_or(false);

    if !is_gif {
        if let Ok(metadata) = tokio::fs::metadata(&preview_file).await {
            let key: ThumbKey = (preview_file.clone(), metadata.len(), metadata.modified().ok());
            let cached = THUMB_CACHE.read().await.get(&key).cloned();
            let thumb = match cached {
                Some(entry) => entry,
                None => {
                    let source = preview_file.clone();
                    let entry = match tokio::task::spawn_blocking(move || make_thumbnail(&source)).await {
                        Ok(Ok(thumb)) => thumb.map(Arc::new),
                        Ok(Err(e)) => {
                            tracing::warn!("Thumbnail generation failed for {:?}: {}", preview_file, e);
                            None
                        }
                        Err(e) => {
                            tracing::warn!("Thumbnail task failed for {:?}: {}", preview_file, e);
                            None
                        }
                    };
                    THUMB_CACHE.write().await.insert(key, entry.clone());
                    entry
                }
            };
            if let Some(thumb) = thumb {
                return Ok(bytes_response(thumb.0.clone(), thumb.1));
            }
        }
    }

    match serve_image_file(&preview_file).await {
        Ok(response) => Ok(response),
        Err(e) => {
            tracing::error!("Error serving file {:?}: {}", preview_file, e);
            Ok(error_reply("Failed to read preview file".to_string(), StatusCode::INTERNAL_SERVER_ERROR))
        }
    }
}

fn bytes_response(bytes: Vec<u8>, mime_type: &str) -> warp::reply::Response {
    let mut response = warp::reply::Response::new(bytes.into());
    response
        .headers_mut()
        .insert("content-type", mime_type.parse().unwrap());
    for (key, value) in CACHE_HEADERS.iter() {
        response.headers_mut().insert(*key, value.parse().unwrap());
    }
    response
}

async fn serve_image_file(
    file_path: &Path,
) -> Result<warp::reply::Response, Box<dyn std::error::Error + Send + Sync>> {
    let file_contents = tokio::fs::read(file_path).await?;

    let mime_type = mime_guess::from_path(file_path)
        .first_or_octet_stream()
        .to_string();

    let mut response = warp::reply::Response::new(file_contents.into());

    response
        .headers_mut()
        .insert("content-type", mime_type.parse().unwrap());

    for (key, value) in CACHE_HEADERS.iter() {
        response.headers_mut().insert(*key, value.parse().unwrap());
    }

    Ok(response)
}

async fn handle_health_check() -> Result<impl Reply, Rejection> {
    let health_response = HealthResponse::new();
    Ok(warp::reply::json(&health_response))
}

pub fn create_routes() -> impl Filter<Extract = impl Reply, Error = Infallible> + Clone {
    let cors = warp::cors()
        .allow_origins(vec!["http://localhost:3420", "tauri://localhost"])
        .allow_headers(vec!["content-type"])
        .allow_methods(vec!["GET"]);

    let preview_route = warp::path("preview")
        .and(warp::path::tail())
        .and(warp::get())
        .map(|tail: warp::path::Tail| tail.as_str().to_string())
        .and_then(handle_preview_image);

    let thumb_route = warp::path("thumb")
        .and(warp::path::tail())
        .and(warp::get())
        .map(|tail: warp::path::Tail| tail.as_str().to_string())
        .and_then(handle_thumb_image);

    let health_route = warp::path("health")
        .and(warp::get())
        .and_then(handle_health_check);

    preview_route
        .or(thumb_route)
        .or(health_route)
        .with(cors)
        .recover(handle_rejection)
}

pub async fn start_image_server(port: u16) -> Result<(), Box<dyn std::error::Error>> {
    tracing::info!("Starting WWMM Image Server on 127.0.0.1:{}", port);

    let routes = create_routes();

    warp::serve(routes).run(([127, 0, 0, 1], port)).await;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    #[tokio::test]
    async fn test_health_check() {
        let routes = create_routes();

        let response = warp::test::request()
            .method("GET")
            .path("/health")
            .reply(&routes)
            .await;

        assert_eq!(response.status(), 200);
    }

    #[tokio::test]
    async fn test_preview_image_not_found() {
        let routes = create_routes();

        let response = warp::test::request()
            .method("GET")
            .path("/preview/nonexistent/path")
            .reply(&routes)
            .await;

        assert_eq!(response.status(), 404);
    }

    #[tokio::test]
    async fn test_preview_image_success() {
        let temp_dir = TempDir::new().unwrap();
        let preview_path = temp_dir.path().join("preview.png");
        fs::write(&preview_path, b"fake png data").unwrap();

        let routes = create_routes();
        let path_str = temp_dir.path().to_str().unwrap();

        let response = warp::test::request()
            .method("GET")
            .path(&format!("/preview/{}", path_str))
            .reply(&routes)
            .await;

        assert_eq!(response.status(), 200);
    }
}
