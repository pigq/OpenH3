//! Public v2 projection. Unknown fields never cross this allow-listed boundary.
use super::*;
use serde_json::Value;
use std::collections::HashMap;

#[derive(Deserialize)]
struct Catalog {
    version: u8,
    #[serde(default, deserialize_with = "present_identity")]
    account_id: Option<String>,
    #[serde(default, deserialize_with = "present_identity")]
    account_key: Option<String>,
    models: Vec<Value>,
}

fn present_identity<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<String>, D::Error> {
    String::deserialize(deserializer).map(Some)
}

#[derive(Deserialize)]
struct Model {
    model_id: String,
    display_name: String,
    kind: CloudMediaKind,
    modes: Vec<Value>,
    image_input: Option<Value>,
    #[serde(default)]
    sizes: Vec<String>,
    #[serde(default)]
    ratios: Vec<String>,
    duration: Option<CloudMediaDuration>,
    features: Option<Value>,
    price: Option<Value>,
}

#[derive(Deserialize)]
struct ImageInput {
    max_count: u32,
    mime_types: Vec<String>,
    max_bytes: u64,
    max_total_bytes: u64,
    roles: Vec<Value>,
}

fn strings(values: &[String], grant: &Stored) -> bool {
    values.len() <= 128
        && values
            .iter()
            .enumerate()
            .all(|(i, value)| label(value, 256) && !contains_grant_secret(value, grant) && !values[..i].contains(value))
}

fn image_input(value: Value, kind: CloudMediaKind) -> Option<CloudMediaImageInput> {
    let input: ImageInput = serde_json::from_value(value).ok()?;
    if input.max_count == 0
        || input.max_bytes == 0
        || input.max_total_bytes == 0
        || input.mime_types.len() > 32
        || input.roles.len() > 32
    {
        return None;
    }
    let mut mime_types = Vec::new();
    for mime in input.mime_types {
        if matches!(mime.as_str(), "image/png" | "image/jpeg" | "image/webp") && !mime_types.contains(&mime) {
            mime_types.push(mime);
        }
    }
    let mut roles = Vec::new();
    for raw in input.roles {
        if let Ok(role) = serde_json::from_value::<CloudMediaReferenceRole>(raw)
            && !roles.contains(&role)
        {
            roles.push(role);
        }
    }
    if mime_types.is_empty() || roles.is_empty() {
        return None;
    }
    let (max_count, total) = match kind {
        CloudMediaKind::Image => (4, 16 * MIB),
        CloudMediaKind::Video => (9, 24 * MIB),
    };
    let max_count = input.max_count.min(max_count);
    let max_bytes = input.max_bytes.min((4 * MIB) as u64);
    Some(CloudMediaImageInput {
        max_count,
        max_bytes,
        max_total_bytes: input
            .max_total_bytes
            .min(total as u64)
            .min(max_bytes * u64::from(max_count)),
        mime_types,
        roles,
    })
}

fn duration_valid(duration: &CloudMediaDuration) -> bool {
    duration.min_seconds > 0
        && duration.max_seconds <= 3600
        && duration.min_seconds <= duration.default_seconds
        && duration.default_seconds <= duration.max_seconds
        && duration.options_seconds.as_ref().is_none_or(|values| {
            !values.is_empty()
                && values.len() <= 128
                && values.iter().enumerate().all(|(i, value)| {
                    (duration.min_seconds..=duration.max_seconds).contains(value) && !values[..i].contains(value)
                })
                && values.contains(&duration.default_seconds)
        })
}

fn price(value: Value) -> Option<CloudMediaPrice> {
    let fields = value.as_object()?;
    let unit = serde_json::from_value(fields.get("unit")?.clone()).ok()?;
    let usd = fields.get("usd")?.as_f64()?;
    // Match the renderer's numeric safety boundary; prices are display-only, never local billing values.
    if !usd.is_finite() || !(0.0..=9_007_199_254_740_991.0).contains(&usd) {
        return None;
    }
    let from = match fields.get("from") {
        None => None,
        Some(value) => Some(value.as_bool()?),
    };
    Some(CloudMediaPrice { unit, usd, from })
}

fn model(value: Value, grant: &Stored) -> Option<CloudMediaModelV2> {
    let raw: Model = serde_json::from_value(value).ok()?;
    if !label(&raw.model_id, 256)
        || !label(&raw.display_name, 256)
        || contains_grant_secret(&raw.model_id, grant)
        || contains_grant_secret(&raw.display_name, grant)
        || raw.modes.len() > 128
        || !strings(&raw.sizes, grant)
        || !strings(&raw.ratios, grant)
        || raw.duration.as_ref().is_some_and(|duration| !duration_valid(duration))
    {
        return None;
    }
    let image_input = raw.image_input.and_then(|value| image_input(value, raw.kind));
    let input_allows = |count, roles: &[CloudMediaReferenceRole]| {
        image_input
            .as_ref()
            .is_some_and(|input| input.max_count >= count && roles.iter().all(|role| input.roles.contains(role)))
    };
    let mut modes = Vec::new();
    for value in raw.modes {
        let Ok(mode) = serde_json::from_value::<CloudMediaMode>(value) else {
            continue;
        };
        use CloudMediaMode::*;
        use CloudMediaReferenceRole::*;
        let valid = match (raw.kind, mode) {
            (CloudMediaKind::Image, TextToImage) | (CloudMediaKind::Video, TextToVideo) => true,
            (CloudMediaKind::Image, ImageEdit) | (CloudMediaKind::Video, MultiReferenceVideo) => {
                input_allows(1, &[Reference])
            }
            (CloudMediaKind::Video, FirstFrameToVideo) => input_allows(1, &[FirstFrame]),
            (CloudMediaKind::Video, FirstLastFrameToVideo) => input_allows(2, &[FirstFrame, LastFrame]),
            _ => false,
        };
        if valid && !modes.contains(&mode) {
            modes.push(mode);
        }
    }
    if modes.is_empty() {
        return None;
    }
    let feature = |name: &str| {
        raw.features
            .as_ref()
            .and_then(|value| value.get(name))
            .and_then(Value::as_bool)
            == Some(true)
    };
    let mut features = CloudMediaFeatures {
        seed: feature("seed"),
        audio: feature("audio"),
        ..CloudMediaFeatures::default()
    };
    // There is no v2 binary transport for video/audio inputs in this client.
    features.input_video = false;
    features.input_audio = false;
    if raw.kind == CloudMediaKind::Image {
        features.audio = false;
    }
    Some(CloudMediaModelV2 {
        model_id: raw.model_id,
        display_name: raw.display_name,
        kind: raw.kind,
        modes,
        image_input,
        sizes: raw.sizes,
        ratios: raw.ratios,
        duration: if raw.kind == CloudMediaKind::Video {
            raw.duration
        } else {
            None
        },
        features,
        price: raw.price.and_then(price),
    })
}

impl CloudAccountService {
    async fn media_catalog_v2_for(&self, grant: &Stored) -> Result<Vec<CloudMediaModelV2>> {
        let response = self
            .gateway()?
            .get::<Catalog>("media-models/v2", Some(&grant.credentials.access_token))
            .await;
        let catalog = self.invalidate_auth(grant, response).await?;
        if catalog.version != 2
            || catalog.models.len() > 2048
            || catalog
                .account_id
                .as_ref()
                .is_some_and(|id| id != &grant.account.id || !label(id, 64) || contains_grant_secret(id, grant))
            || catalog
                .account_key
                .as_ref()
                .is_some_and(|key| !label(key, 256) || contains_grant_secret(key, grant))
        {
            return Err(Error::Protocol);
        }
        // All occurrences of an ambiguous ID are removed, including malformed entries.
        let mut counts = HashMap::new();
        for value in &catalog.models {
            if let Some(id) = value.get("model_id").and_then(Value::as_str) {
                *counts.entry(id.to_owned()).or_insert(0usize) += 1;
            }
        }
        let models = catalog
            .models
            .into_iter()
            .filter(|value| {
                value
                    .get("model_id")
                    .and_then(Value::as_str)
                    .is_some_and(|id| counts.get(id) == Some(&1))
            })
            .filter_map(|value| model(value, grant))
            .collect();
        self.check_generation(&grant.owner, grant.generation).await?;
        Ok(models)
    }

    pub async fn media_models_v2(&self, owner: &str) -> Result<CloudMediaModelsV2> {
        let grant = self.connected(owner).await?;
        let models = self.media_catalog_v2_for(&grant).await?;
        // Reuse the validated current-grant identity, never the gateway's projection.
        binding_id(&grant)?;
        Ok(CloudMediaModelsV2 {
            version: 2,
            account_key: media_account_key(&grant.owner, &grant.issuer, &grant.account.id)?,
            account_id: grant.account.id,
            models,
        })
    }

    async fn admitted_v2(
        &self,
        owner: &str,
        binding: &str,
        id: &str,
        mode: CloudMediaMode,
        kind: CloudMediaKind,
    ) -> Result<(Stored, CloudMediaModelV2)> {
        let grant = self.media_grant(owner, binding).await?;
        let model = self
            .media_catalog_v2_for(&grant)
            .await?
            .into_iter()
            .find(|model| model.model_id == id && model.kind == kind)
            .ok_or(Error::MediaModelUnavailable)?;
        if !model.modes.contains(&mode) {
            return Err(Error::MediaCapabilityUnsupported);
        }
        Ok((grant, model))
    }

    pub async fn generate_image_v2(
        &self,
        owner: &str,
        input: CloudMediaImageRequestV2,
    ) -> Result<(&'static str, Vec<u8>)> {
        let _slot = self.transfer_slot()?;
        let mut body = media_body(input.model.clone(), input.prompt, None, true)?;
        let (grant, model) = self
            .admitted_v2(owner, &input.binding, &input.model, input.mode, CloudMediaKind::Image)
            .await?;
        parameters(
            &mut body,
            &model,
            input.mode,
            input.size,
            input.ratio,
            None,
            input.references,
            input.options,
        )?;
        body["response_format"] = "b64_json".into();
        body["n"] = 1.into();
        body_budget(&body, 24 * MIB)?;
        let path = match input.mode {
            CloudMediaMode::TextToImage => "v1/images/generations",
            CloudMediaMode::ImageEdit => "v1/images/edits",
            _ => return Err(Error::MediaCapabilityUnsupported),
        };
        // These fixed native routes use the explicit v2 fields. No conversion or paid fallback is allowed.
        let bytes = self
            .infer(&grant, path, Some(&body), IMAGE_LIMIT.div_ceil(3) * 4 + 65536)
            .await?;
        let output: ImageResult = serde_json::from_slice(&bytes).map_err(|_| Error::Protocol)?;
        drop(bytes);
        let image = decode_image(&output.data[0].b64_json, IMAGE_LIMIT).ok_or(Error::Protocol)?;
        self.check_generation(owner, grant.generation).await?;
        Ok(image)
    }

    pub async fn create_video_v2(&self, owner: &str, input: CloudMediaVideoRequestV2) -> Result<CloudMediaJob> {
        let _slot = self.transfer_slot()?;
        let mut body = media_body(input.model.clone(), input.prompt, None, false)?;
        let (grant, model) = self
            .admitted_v2(owner, &input.binding, &input.model, input.mode, CloudMediaKind::Video)
            .await?;
        parameters(
            &mut body,
            &model,
            input.mode,
            input.size,
            input.ratio,
            input.seconds,
            input.references,
            input.options,
        )?;
        body_budget(&body, 32 * MIB)?;
        let bytes = self.infer(&grant, "v1/videos", Some(&body), 65536).await?;
        let remote: RemoteJob = serde_json::from_slice(&bytes).map_err(|_| Error::Protocol)?;
        if !task_id(&remote.id) {
            return Err(Error::Protocol);
        }
        let payload = serde_json::to_string(&(input.binding, remote.id)).map_err(|_| Error::Storage)?;
        let job_id = encrypt_string(&payload, &self.media_job_key()).map_err(|_| Error::Storage)?;
        Ok(CloudMediaJob {
            job_id,
            status: remote.status,
        })
    }
}

#[allow(clippy::too_many_arguments)]
fn parameters(
    body: &mut Value,
    model: &CloudMediaModelV2,
    mode: CloudMediaMode,
    size: Option<String>,
    ratio: Option<String>,
    seconds: Option<u32>,
    references: Vec<CloudMediaReferenceV2>,
    options: Option<CloudMediaOptions>,
) -> Result<()> {
    body["mode"] = serde_json::to_value(mode).map_err(|_| Error::Storage)?;
    if let Some(size) = size {
        if !model.sizes.contains(&size) {
            return Err(Error::MediaSizeUnsupported);
        }
        body["size"] = size.into();
    }
    if let Some(ratio) = ratio {
        if !model.ratios.contains(&ratio) {
            return Err(Error::MediaRatioUnsupported);
        }
        body["ratio"] = ratio.into();
    }
    let seconds = seconds.or_else(|| model.duration.as_ref().map(|duration| duration.default_seconds));
    if let Some(seconds) = seconds {
        if !model.duration.as_ref().is_some_and(|duration| {
            (duration.min_seconds..=duration.max_seconds).contains(&seconds)
                && duration
                    .options_seconds
                    .as_ref()
                    .is_none_or(|values| values.contains(&seconds))
        }) {
            return Err(Error::MediaDurationUnsupported);
        }
        body["seconds"] = seconds.into();
    }
    if let Some(options) = options {
        if options
            .seed
            .is_some_and(|seed| !model.features.seed || seed > i32::MAX as u32)
            || options.audio.is_some() && !model.features.audio
        {
            return Err(Error::MediaOptionUnsupported);
        }
        body["options"] = serde_json::to_value(options).map_err(|_| Error::Storage)?;
    }
    validate_references(model, mode, &references)?;
    if !references.is_empty() {
        body["references"] = serde_json::to_value(references).map_err(|_| Error::Storage)?;
    }
    Ok(())
}

fn validate_references(
    model: &CloudMediaModelV2,
    mode: CloudMediaMode,
    references: &[CloudMediaReferenceV2],
) -> Result<()> {
    use CloudMediaMode::*;
    use CloudMediaReferenceRole::*;
    let count = references.len();
    let valid_count = match mode {
        TextToImage | TextToVideo => count == 0,
        ImageEdit | MultiReferenceVideo => count > 0,
        FirstFrameToVideo => count == 1,
        FirstLastFrameToVideo => count == 2,
    };
    if !valid_count {
        return Err(Error::MediaReferenceCountUnsupported);
    }
    if count == 0 {
        return Ok(());
    }
    let input = model.image_input.as_ref().ok_or(Error::MediaCapabilityUnsupported)?;
    if count > input.max_count as usize {
        return Err(Error::MediaReferenceCountUnsupported);
    }
    let mut total = 0u64;
    for (index, reference) in references.iter().enumerate() {
        let expected = match mode {
            ImageEdit | MultiReferenceVideo => Reference,
            FirstFrameToVideo => FirstFrame,
            FirstLastFrameToVideo if index == 0 => FirstFrame,
            FirstLastFrameToVideo => LastFrame,
            _ => return Err(Error::MediaInputInvalid),
        };
        if reference.role != expected || !input.roles.contains(&reference.role) {
            return Err(Error::MediaInputInvalid);
        }
        if !input.mime_types.contains(&reference.mime_type) {
            return Err(Error::MediaReferenceFormatUnsupported);
        }
        let limit = input.max_bytes as usize;
        if reference.data.len() > limit.div_ceil(3) * 4 {
            return Err(Error::MediaReferenceTooLarge);
        }
        let bytes = STANDARD.decode(&reference.data).map_err(|_| Error::MediaInputInvalid)?;
        if bytes.len() > limit {
            return Err(Error::MediaReferenceTooLarge);
        }
        total += bytes.len() as u64;
        if total > input.max_total_bytes {
            return Err(Error::MediaReferenceTooLarge);
        }
        if image_mime(&bytes) != Some(reference.mime_type.as_str()) {
            return Err(Error::MediaReferenceFormatUnsupported);
        }
    }
    Ok(())
}

/// Count the fully encoded JSON without allocating another copy of private reference bytes.
fn body_budget(body: &Value, limit: usize) -> Result<()> {
    struct Budget(usize);
    impl std::io::Write for Budget {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0 = self
                .0
                .checked_sub(bytes.len())
                .ok_or(std::io::ErrorKind::FileTooLarge)?;
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    serde_json::to_writer(Budget(limit), body).map_err(|_| Error::MediaReferenceTooLarge)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn video_model() -> CloudMediaModelV2 {
        CloudMediaModelV2 {
            model_id: "video".into(),
            display_name: "Video".into(),
            kind: CloudMediaKind::Video,
            modes: vec![CloudMediaMode::MultiReferenceVideo],
            image_input: Some(CloudMediaImageInput {
                max_count: 9,
                max_bytes: (4 * MIB) as u64,
                max_total_bytes: (24 * MIB) as u64,
                mime_types: vec!["image/png".into()],
                roles: vec![CloudMediaReferenceRole::Reference],
            }),
            sizes: vec![],
            ratios: vec![],
            duration: None,
            features: CloudMediaFeatures::default(),
            price: None,
        }
    }

    #[test]
    fn decoded_aggregate_and_encoded_body_budgets_are_independent() {
        let model = video_model();
        let mut bytes = vec![0; 4 * MIB];
        bytes[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
        let encoded = STANDARD.encode(bytes);
        let mut references: Vec<_> = (0..6)
            .map(|_| CloudMediaReferenceV2 {
                mime_type: "image/png".into(),
                data: encoded.clone(),
                role: CloudMediaReferenceRole::Reference,
            })
            .collect();
        assert_eq!(
            validate_references(&model, CloudMediaMode::MultiReferenceVideo, &references),
            Ok(())
        );
        // 24 MiB of decoded bytes already consumes 32 MiB in base64; JSON overhead cannot fit.
        let body = json!({"mode":"multi_reference_video", "references": references});
        assert_eq!(body_budget(&body, 32 * MIB), Err(Error::MediaReferenceTooLarge));
        references.push(CloudMediaReferenceV2 {
            mime_type: "image/png".into(),
            data: STANDARD.encode(b"\x89PNG\r\n\x1a\n"),
            role: CloudMediaReferenceRole::Reference,
        });
        assert_eq!(
            validate_references(&model, CloudMediaMode::MultiReferenceVideo, &references),
            Err(Error::MediaReferenceTooLarge)
        );
        references.pop();
        let mut smaller = model;
        smaller.image_input.as_mut().unwrap().max_total_bytes = (24 * MIB - 1) as u64;
        assert_eq!(
            validate_references(&smaller, CloudMediaMode::MultiReferenceVideo, &references),
            Err(Error::MediaReferenceTooLarge)
        );
    }

    #[test]
    fn encoded_body_budget_counts_json_escaping_and_exact_limit() {
        // Two backslashes and a quote require JSON escaping; this serializes to exactly 14 bytes.
        let body = json!({"a":"\\\\\""});
        assert_eq!(serde_json::to_string(&body).unwrap().len(), 14);
        assert_eq!(body_budget(&body, 14), Ok(()));
        assert_eq!(body_budget(&body, 13), Err(Error::MediaReferenceTooLarge));
    }
}
