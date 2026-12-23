//! A model's local planning limits are independent of fields sent on the wire.
use super::ManagedModelSelection;
use aion_config::compact::CompactConfig;

// A new model works immediately. Its planning estimate can be lowered by
// the existing compact.context_window setting and never becomes a wire cap.
const UNKNOWN_WINDOW: usize = 128_000;

#[derive(Clone, Copy)]
struct Profile {
    window: usize,
    max_input: usize,
    max_output: u32,
}

fn profile(model: &str) -> Option<Profile> {
    // Match verified IDs, not families: a new variant may have a smaller window.
    // https://developers.openai.com/api/docs/models/gpt-6.3-astra
    // 6.2/6.3 publish the input ceiling. On 6/6.1 we reserve one full
    // response from the advertised window as a local planning estimate.
    if [
        "gpt-6.3-astra",
        "gpt-6.2-astra",
        "gpt-6.2-sol",
        "gpt-6.1-sol",
        "gpt-6-astra",
        "gpt-6-sol",
    ]
    .iter()
    .any(|id| model.eq_ignore_ascii_case(id))
    {
        return Some(Profile {
            window: 1_050_000,
            max_input: 922_000,
            max_output: 128_000,
        });
    }
    // https://docs.z.ai/guides/llm/glm-5.1
    if model.eq_ignore_ascii_case("glm-5.1") {
        return Some(Profile {
            window: 200_000,
            max_input: 200_000,
            max_output: 128_000,
        });
    }
    // Streaming, single hop. https://ai.google.dev/gemini-api/docs/long-decode
    if ["gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon", "gemini-helium"]
        .iter()
        .any(|id| model.eq_ignore_ascii_case(id))
    {
        return Some(Profile {
            window: 1_048_576,
            max_input: 1_048_576,
            max_output: 65_536,
        });
    }
    None
}

/// Use the intersection of the legacy gateway and actual model limits.
fn input_limits(model: &str, legacy: Option<u64>, estimate: usize) -> (usize, usize) {
    let known = profile(model);
    let window = match (legacy, known) {
        (Some(n), Some(p)) => (n as usize).min(p.window),
        (Some(n), None) => n as usize,
        (None, Some(p)) => p.window,
        (None, None) => estimate.min(UNKNOWN_WINDOW),
    };
    (window, known.map_or(window, |p| p.max_input.min(window)))
}

/// Local input allowance for workers which plan their own explicit responses.
pub fn input_budget(model: &str, legacy: Option<u64>, output: u64) -> u64 {
    let (window, max_input) = input_limits(model, legacy, UNKNOWN_WINDOW);
    (window as u64).saturating_sub(output).min(max_input as u64)
}

impl ManagedModelSelection {
    pub(super) fn configure_compaction(self, model: &str, config: &mut CompactConfig) {
        let (window, max_input) = input_limits(model, self.context_limit, config.context_window);
        let output = self.max_output_tokens.map_or(window, |n| n as usize);
        let reserve = config.output_reserve.min(window / 8).min(output);
        config.context_window = window;
        // Both automatic and emergency checks operate on the total window.
        // A separate input ceiling must constrain both, even on a tools turn.
        config.output_reserve = reserve.max(window - max_input);
        config.autocompact_buffer = config.autocompact_buffer.min(window / 16);
        config.emergency_buffer = config.emergency_buffer.min(window / 64).max(window - max_input);
        let threshold = window.saturating_sub(config.output_reserve + config.autocompact_buffer);
        config.autocompact_threshold_pct = config
            .autocompact_threshold_pct
            .filter(|pct| window * usize::from(*pct) / 100 <= threshold);
    }

    /// Only legacy catalogs provide a default output. In negotiated mode,
    /// clamp an explicit worker request but never manufacture a default.
    pub(super) fn output_budget(self, model: &str, requested: Option<u32>) -> Option<u32> {
        let legacy = self.max_output_tokens.map(|n| n as u32);
        let requested = requested.or(legacy)?;
        let capped = legacy.map_or(requested, |n| requested.min(n));
        Some(profile(model).map_or(capped, |p| capped.min(p.max_output)))
    }
}
