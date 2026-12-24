//! Structured Reader-native text (`papertok-reader-text`) units for whole-paper
//! parallel translation, partial rewrites, and anchored explanations.
//!
//! Format produced by `src/utils/reader-native-version.ts`:
//!
//! ```text
//! <<<title>>>
//! Paper Title
//!
//! <<<a:0>>>
//! First abstract paragraph with ⟪M0⟫ and ⟪R0⟫.
//! ```
//!
//! Every `<<<unitId>>>` header uniquely identifies its block in the Reader document,
//! eliminating ambiguity even for identical repeated headings ("Results", "Discussion").

use super::translation_units::{Passage, Unit};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

/// Reserved virtual path for the open paper's structured Reader text.
pub(crate) const PATH: &str = "papertok-reader-text";
/// Maximum byte length of a single worker translation unit before splitting on sentence boundaries.
const MAX_UNIT_BYTES: usize = 7_500;
/// Safe upper bound for the serialized JSON of a `prepare_reader_edit` call (limit is 24,576).
const JSON_LIMIT: usize = 23_500;

const TOKEN_OPEN: char = '⟪';
const TOKEN_CLOSE: char = '⟫';

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct BlockSpan {
    pub(crate) id: String,
    /// Byte offset of `<<<id>>>` in the canonical text.
    pub(crate) header_start: usize,
    /// Byte offset where the body text starts (immediately after `<<<id>>>\n`).
    pub(crate) body_start: usize,
    /// Byte offset where the body text ends (before the separating blank line or EOF).
    pub(crate) body_end: usize,
}

/// Lowercase 64-hex SHA-256 fingerprint of the canonical Reader text.
pub(crate) fn revision(content: &str) -> String {
    format!("{:x}", Sha256::digest(content.as_bytes()))
}

fn valid_unit_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b':' | b'_' | b'-'))
}

fn header_id(line: &str) -> Option<&str> {
    let trimmed = line.trim_end_matches(['\r', '\n']);
    let inner = trimmed.strip_prefix("<<<")?.strip_suffix(">>>")?;
    valid_unit_id(inner).then_some(inner)
}

/// Parses all `<<<id>>>` unit blocks from canonical `papertok-reader-text`.
pub(crate) fn parse_blocks(content: &str) -> Vec<BlockSpan> {
    let mut headers: Vec<(usize, usize, String)> = Vec::new();
    let mut offset = 0;
    for line in content.split_inclusive('\n') {
        let next = offset + line.len();
        if let Some(id) = header_id(line) {
            headers.push((offset, next, id.to_owned()));
        }
        offset = next;
    }
    let mut blocks = Vec::with_capacity(headers.len());
    for i in 0..headers.len() {
        let (header_start, body_start, ref id) = headers[i];
        let raw_end = headers
            .get(i + 1)
            .map_or(content.len(), |(next_start, _, _)| *next_start);
        let mut body_end = raw_end;
        while body_end > body_start && matches!(content.as_bytes()[body_end - 1], b'\n' | b'\r') {
            body_end -= 1;
        }
        blocks.push(BlockSpan {
            id: id.clone(),
            header_start,
            body_start,
            body_end,
        });
    }
    blocks
}

/// Checks whether a token body inside `⟪...⟫` matches `[MRLIB]\d+`.
fn valid_token_body(body: &str) -> bool {
    let mut bytes = body.bytes();
    let Some(kind) = bytes.next() else {
        return false;
    };
    if !matches!(kind, b'M' | b'R' | b'L' | b'I' | b'B') {
        return false;
    }
    let digits = &body[1..];
    !digits.is_empty() && digits.len() <= 8 && digits.bytes().all(|b| b.is_ascii_digit())
}

/// Extracts all atomic `⟪[MRLIB]\d+⟫` tokens from `text`.
/// Returns `Err` if any unescaped `⟪` or `⟫` is malformed or unmatched.
pub(crate) fn extract_tokens(text: &str) -> Result<BTreeMap<String, usize>, &'static str> {
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut chars = text.char_indices().peekable();
    while let Some((idx, ch)) = chars.next() {
        if ch == '\\' {
            if let Some(&(_, next)) = chars.peek() {
                if next == '\\' || next == TOKEN_OPEN || next == TOKEN_CLOSE {
                    chars.next();
                    continue;
                }
            }
            continue;
        }
        if ch == TOKEN_CLOSE {
            return Err("Unmatched closing placeholder token ⟫.");
        }
        if ch == TOKEN_OPEN {
            let body_start = idx + TOKEN_OPEN.len_utf8();
            let mut close_idx = None;
            for (inner_idx, inner_ch) in chars.by_ref() {
                if inner_ch == TOKEN_OPEN {
                    return Err("Nested or unclosed placeholder token ⟪.");
                }
                if inner_ch == TOKEN_CLOSE {
                    close_idx = Some(inner_idx);
                    break;
                }
            }
            let Some(body_end) = close_idx else {
                return Err("Unclosed placeholder token ⟪.");
            };
            let body = &text[body_start..body_end];
            if !valid_token_body(body) {
                return Err("Invalid placeholder token format inside ⟪...⟫.");
            }
            let full = format!("{TOKEN_OPEN}{body}{TOKEN_CLOSE}");
            *counts.entry(full).or_insert(0) += 1;
        }
    }
    Ok(counts)
}

/// True when `text` contains at least one Unicode letter outside `⟪...⟫` tokens.
fn has_translatable_letters(text: &str) -> bool {
    let mut in_token = false;
    let mut escaped = false;
    for ch in text.chars() {
        if escaped {
            escaped = false;
            if ch.is_alphabetic() {
                return true;
            }
            continue;
        }
        if ch == '\\' {
            escaped = true;
            continue;
        }
        if ch == TOKEN_OPEN {
            in_token = true;
            continue;
        }
        if ch == TOKEN_CLOSE {
            in_token = false;
            continue;
        }
        if !in_token && ch.is_alphabetic() {
            return true;
        }
    }
    false
}

/// Both paged reads and translations must keep each escaped character and placeholder intact.
pub(super) fn prefix_len(text: &str, limit: usize) -> usize {
    let escaped = |at| {
        text.as_bytes()[..at]
            .iter()
            .rev()
            .take_while(|&&byte| byte == b'\\')
            .count()
            % 2
            == 1
    };
    let mut end = text.floor_char_boundary(limit);
    if let Some(open) = text[..end].rfind(TOKEN_OPEN) {
        if open > 0 && !escaped(open) && !text[open..end].contains(TOKEN_CLOSE) {
            end = open;
        }
    }
    if end > 1 && escaped(end) {
        end -= 1;
    }
    end
}

/// Splits a long byte slice `[start..end]` into sub-units <= `MAX_UNIT_BYTES` without ever
/// splitting inside a UTF-8 character or inside an atomic `⟪...⟫` token.
fn split_long_span(content: &str, start: usize, end: usize) -> Vec<Unit> {
    if end - start <= MAX_UNIT_BYTES {
        return vec![Unit {
            start,
            end,
            followed_by: None,
        }];
    }
    let mut out = Vec::new();
    let mut cursor = start;
    while cursor < end {
        if end - cursor <= MAX_UNIT_BYTES {
            let trimmed_start = cursor
                + content[cursor..end]
                    .bytes()
                    .take_while(|b| b.is_ascii_whitespace())
                    .count();
            let mut trimmed_end = end;
            while trimmed_end > trimmed_start
                && content.as_bytes()[trimmed_end - 1].is_ascii_whitespace()
            {
                trimmed_end -= 1;
            }
            if trimmed_start < trimmed_end {
                out.push(Unit {
                    start: trimmed_start,
                    end: trimmed_end,
                    followed_by: None,
                });
            }
            break;
        }
        let target = cursor + MAX_UNIT_BYTES;
        let mut best_sentence = None;
        let mut best_space = None;
        let mut in_token = false;
        let mut escaped = false;
        let mut prev_sentence_punct = false;
        for (rel, ch) in content[cursor..end].char_indices() {
            let abs = cursor + rel;
            if abs > target {
                break;
            }
            if escaped {
                escaped = false;
                prev_sentence_punct = false;
                continue;
            }
            if !in_token && ch == '\\' {
                escaped = true;
                prev_sentence_punct = false;
                continue;
            }
            if ch == TOKEN_OPEN {
                in_token = true;
                prev_sentence_punct = false;
                continue;
            }
            if ch == TOKEN_CLOSE {
                in_token = false;
                prev_sentence_punct = false;
                continue;
            }
            if in_token {
                continue;
            }
            if ch.is_whitespace() && abs > cursor {
                best_space = Some(abs);
                if prev_sentence_punct || ch == '\n' {
                    best_sentence = Some(abs);
                }
            }
            prev_sentence_punct = matches!(ch, '.' | '?' | '!' | '。' | '？' | '！');
        }
        let split_at = best_sentence
            .or(best_space)
            .unwrap_or_else(|| cursor + prefix_len(&content[cursor..end], MAX_UNIT_BYTES));
        let trimmed_start = cursor
            + content[cursor..split_at]
                .bytes()
                .take_while(|b| b.is_ascii_whitespace())
                .count();
        let mut trimmed_end = split_at;
        while trimmed_end > trimmed_start
            && content.as_bytes()[trimmed_end - 1].is_ascii_whitespace()
        {
            trimmed_end -= 1;
        }
        if trimmed_start < trimmed_end {
            out.push(Unit {
                start: trimmed_start,
                end: trimmed_end,
                followed_by: None,
            });
        }
        cursor = split_at;
        while cursor < end && content.as_bytes()[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
    }
    out
}

/// Scans canonical `papertok-reader-text` into translation units covering every prose-bearing block.
pub(crate) fn scan(content: &str) -> Vec<Unit> {
    let mut units = Vec::new();
    for block in parse_blocks(content) {
        if block.body_start >= block.body_end {
            continue;
        }
        let body = &content[block.body_start..block.body_end];
        if !has_translatable_letters(body) {
            continue;
        }
        units.extend(split_long_span(content, block.body_start, block.body_end));
    }
    units
}

/// Strict token check for automated parallel translation of one Reader-native unit.
pub(crate) fn check_translation(original: &str, translated: &str) -> Result<(), &'static str> {
    if translated.trim().is_empty() || translated.contains('\0') {
        return Err("Empty or invalid translation.");
    }
    if translated.lines().any(|line| header_id(line).is_some()) {
        return Err("Translation must not contain unit delimiter headers.");
    }
    let expected = extract_tokens(original)?;
    let actual = extract_tokens(translated)?;
    if expected != actual {
        return Err("Placeholder tokens did not match the original unit.");
    }
    Ok(())
}

/// Lists missing or duplicated tokens for targeted repair instructions.
pub(crate) fn token_mismatch_hint(original: &str, translated: &str) -> Option<String> {
    let expected = extract_tokens(original).ok()?;
    let actual = extract_tokens(translated).unwrap_or_default();
    if expected == actual {
        return None;
    }
    let mut missing = Vec::new();
    for (token, count) in &expected {
        let have = actual.get(token).copied().unwrap_or(0);
        if have < *count {
            missing.push(token.as_str());
        }
    }
    if missing.is_empty() {
        Some("Keep each placeholder token exactly once without inventing new ones.".into())
    } else {
        Some(format!(
            "Keep these exact placeholder tokens verbatim: {}",
            missing.join(", ")
        ))
    }
}

fn validate_edit_tokens(old: &str, new: &str, location: &str) -> Result<Option<String>, String> {
    let original = extract_tokens(old).unwrap_or_default();
    let edited = extract_tokens(new).map_err(|error| {
        format!("Invalid placeholder token in {location}. {error} Copy tokens like ⟪M0⟫ verbatim.")
    })?;
    for (token, count) in &edited {
        if original
            .get(token)
            .is_none_or(|available| count > available)
        {
            return Err(format!(
                "Unknown or repeated placeholder {token} in {location}. Copy each token from the same passage in oldText."
            ));
        }
    }
    // A rewrite may omit a formula, but line breaks separate structural content such as table rows.
    let mut missing = None;
    for (token, count) in &original {
        if edited.get(token) == Some(count) {
            continue;
        }
        if token.starts_with("⟪B") {
            return Err(format!(
                "Keep the original number of line break tokens {token} in {location}."
            ));
        }
        missing.get_or_insert_with(|| format!("{token} in {location}"));
    }
    Ok(missing)
}

/// The offer specifies the kind. Keep the first omission that only a rewrite allows.
pub(crate) fn validate_prepared_replacement(
    old_text: &str,
    new_text: &str,
) -> Result<Option<String>, String> {
    let old_blocks = parse_blocks(old_text);
    let new_blocks = parse_blocks(new_text);
    if old_blocks.is_empty() {
        if !new_blocks.is_empty() {
            return Err(
                "Do not add <<<unitId>>> headers inside a replacement that did not include them."
                    .into(),
            );
        }
        return validate_edit_tokens(old_text, new_text, "newText");
    }
    let old_ids: Vec<&str> = old_blocks.iter().map(|b| b.id.as_str()).collect();
    let new_ids: Vec<&str> = new_blocks.iter().map(|b| b.id.as_str()).collect();
    if old_ids != new_ids {
        return Err(
            "Keep every <<<unitId>>> header from oldText in newText in the exact same order without adding or removing headers.".into(),
        );
    }
    // A group of passages can start in the previous block, before the first full header.
    let mut missing = validate_edit_tokens(
        &old_text[..old_blocks[0].header_start],
        &new_text[..new_blocks[0].header_start],
        "text before the first header",
    )?;
    for (old_block, new_block) in old_blocks.iter().zip(new_blocks.iter()) {
        let old_body = &old_text[old_block.body_start..old_block.body_end];
        let new_body = &new_text[new_block.body_start..new_block.body_end];
        let location = format!("unit <<<{}>>>", new_block.id);
        missing = missing.or(validate_edit_tokens(old_body, new_body, &location)?);
    }
    Ok(missing)
}

/// Validates that an explanation insertion anchor for `papertok-reader-text` names at least one
/// explicit `<<<unitId>>>` block header so placement is deterministic.
pub(crate) fn validate_anchor(old_text: &str) -> Result<(), String> {
    if parse_blocks(old_text).is_empty() {
        return Err(
            "For papertok-reader-text, insertion.oldText must include the <<<unitId>>> header line of the anchor block.".into(),
        );
    }
    Ok(())
}

/// Packs translated Reader-native units into guaranteed-unique `prepare_reader_edit` passages.
/// Each passage starts on its first block's `<<<unitId>>>` header line, so every passage matches
/// uniquely in `content` even for short repeated headings ("Results", "Conclusion").
pub(crate) fn passages(
    content: &str,
    revision: &str,
    translated: &[(Unit, String)],
    text_limit: usize,
) -> (Vec<Passage>, usize) {
    if translated.is_empty() {
        return (Vec::new(), 0);
    }
    let blocks = parse_blocks(content);
    // Group replacements by their owning block so split sub-units of a single long block
    // always stay inside one coherent replacement span.
    let mut block_edits: Vec<(usize, Vec<&(Unit, String)>)> = Vec::new();
    for item in translated {
        let Some(block_idx) = blocks
            .iter()
            .position(|b| item.0.start >= b.body_start && item.0.end <= b.body_end)
        else {
            continue;
        };
        if let Some(last) = block_edits.last_mut().filter(|(idx, _)| *idx == block_idx) {
            last.1.push(item);
        } else {
            block_edits.push((block_idx, vec![item]));
        }
    }
    let fits_json = |old: &str, new: &str| {
        old.len() + new.len() <= text_limit
            && json!({
                "path": PATH,
                "expectedRevision": revision,
                "oldText": old,
                "newText": new,
            })
            .to_string()
            .len()
                <= JSON_LIMIT
    };

    let mut result = Vec::new();
    let mut omitted = 0usize;
    let mut i = 0;
    while i < block_edits.len() {
        let first_block = &blocks[block_edits[i].0];
        let start = first_block.header_start;
        let mut end = start;
        let mut new_text = String::new();
        let mut next = i;
        while next < block_edits.len() {
            let (block_idx, ref edits) = block_edits[next];
            let block = &blocks[block_idx];
            // Build candidate segment from `end` through `block.body_end`.
            let mut segment = String::new();
            let mut cursor = end;
            for (unit, replacement) in edits {
                segment.push_str(&content[cursor..unit.start]);
                segment.push_str(replacement);
                cursor = unit.end;
            }
            segment.push_str(&content[cursor..block.body_end]);
            let candidate_old = &content[start..block.body_end];
            let candidate_len = new_text.len() + segment.len();
            if next > i
                && (candidate_old.len() + candidate_len > text_limit
                    || !fits_json(candidate_old, &(new_text.clone() + &segment)))
            {
                break;
            }
            new_text.push_str(&segment);
            end = block.body_end;
            next += 1;
        }
        let old = &content[start..end];
        if fits_json(old, &new_text) {
            result.push(Passage {
                start,
                end,
                new_text,
            });
            i = next;
            continue;
        }
        // Single block was oversized even alone: emit each split sub-unit independently if unique.
        let (_, ref edits) = block_edits[i];
        let mut any_emitted = false;
        for (unit, replacement) in edits {
            let sub_old = &content[unit.start..unit.end];
            if content.find(sub_old) == content.rfind(sub_old) && fits_json(sub_old, replacement) {
                result.push(Passage {
                    start: unit.start,
                    end: unit.end,
                    new_text: replacement.clone(),
                });
                any_emitted = true;
            } else {
                omitted += 1;
            }
        }
        if !any_emitted && edits.is_empty() {
            omitted += 1;
        }
        i += 1;
    }
    (result, omitted)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_blocks_and_scans_prose_units() {
        let doc = "<<<title>>>\nAttention Is All You Need\n\n<<<b:0>>>\nResults\n\n<<<b:1>>>\nWe obtain ⟪M0⟫ on ⟪R0⟫.\n\n<<<b:2>>>\n⟪M0⟫\n\n<<<b:3>>>\nResults\n";
        let blocks = parse_blocks(doc);
        assert_eq!(blocks.len(), 5);
        assert_eq!(blocks[0].id, "title");
        assert_eq!(
            &doc[blocks[0].body_start..blocks[0].body_end],
            "Attention Is All You Need"
        );
        let units = scan(doc);
        // b:2 contains only a math token with no letters, so 4 translatable units.
        assert_eq!(units.len(), 4);
        assert_eq!(
            &doc[units[0].start..units[0].end],
            "Attention Is All You Need"
        );
        assert_eq!(&doc[units[1].start..units[1].end], "Results");
        assert_eq!(
            &doc[units[2].start..units[2].end],
            "We obtain ⟪M0⟫ on ⟪R0⟫."
        );
        assert_eq!(&doc[units[3].start..units[3].end], "Results");
    }

    #[test]
    fn repeated_headings_pack_into_guaranteed_unique_passages() {
        let doc = "<<<b:0>>>\nResults\n\n<<<b:1>>>\nFirst.\n\n<<<b:2>>>\nResults\n";
        let rev = revision(doc);
        let units = scan(doc);
        let translated = vec![
            (units[0], "Resultados".into()),
            (units[2], "Resultados".into()),
        ];
        let (packed, omitted) = passages(doc, &rev, &translated, 40);
        assert_eq!(omitted, 0);
        assert_eq!(packed.len(), 2);
        for p in &packed {
            let old = &doc[p.start..p.end];
            assert_eq!(
                doc.find(old),
                doc.rfind(old),
                "passage must be unique: {old}"
            );
        }
        assert_eq!(&doc[packed[0].start..packed[0].end], "<<<b:0>>>\nResults");
        assert_eq!(packed[0].new_text, "<<<b:0>>>\nResultados");
        assert_eq!(&doc[packed[1].start..packed[1].end], "<<<b:2>>>\nResults");
        assert_eq!(packed[1].new_text, "<<<b:2>>>\nResultados");
    }

    #[test]
    fn token_validation_enforces_exact_placeholder_preservation() {
        assert!(check_translation(
            "See ⟪M0⟫ and [Figure 1](⟪R0⟫).",
            "Véase ⟪M0⟫ y [Figura 1](⟪R0⟫)."
        )
        .is_ok());
        assert!(check_translation("See ⟪M0⟫.", "Véase.").is_err());
        assert!(check_translation("See ⟪M0⟫.", "Véase ⟪M0⟫ ⟪M0⟫.").is_err());
        assert!(check_translation("See ⟪M0⟫.", "Véase ⟪M1⟫.").is_err());
        assert!(check_translation("See ⟪M0⟫.", "Véase ⟪M0.").is_err());
        assert!(check_translation("See ⟪M0⟫.", "<<<b:9>>>\nVéase ⟪M0⟫.").is_err());
    }

    #[test]
    fn translations_preserve_explicit_breaks_and_skip_breaks_without_prose() {
        let doc = "<<<b:0>>>\n⟪M0⟫⟪B0⟫⟪M1⟫\n\n<<<b:1>>>\nOne⟪B0⟫Two\n";
        let units = scan(doc);
        assert_eq!(units.len(), 1);
        let source = &doc[units[0].start..units[0].end];
        assert_eq!(source, "One⟪B0⟫Two");
        assert!(check_translation(source, "Uno⟪B0⟫Dos").is_ok());
        assert!(check_translation(source, "Uno\nDos").is_err());
        assert!(check_translation(source, "Uno⟪B0⟫⟪B0⟫Dos").is_err());
        assert!(check_translation("One two", "Uno⟪B0⟫Dos").is_err());
        assert!(check_translation("One two", "Uno\nDos").is_ok());
    }

    #[test]
    fn splits_oversized_unit_without_breaking_tokens() {
        let sentence = "We evaluate the model with ⟪M0⟫ parameters and observe steady gains. ";
        let long_body = sentence.repeat(180); // ~12 KB
        let doc = format!("<<<b:0>>>\n{long_body}\n");
        let units = scan(&doc);
        assert!(units.len() >= 2);
        for unit in &units {
            let chunk = &doc[unit.start..unit.end];
            assert!(chunk.len() <= MAX_UNIT_BYTES);
            assert!(extract_tokens(chunk).is_ok());
        }

        // Escaped backslashes before tokens (`\\⟪M0⟫`) and escaped literal `\⟪` in long spans stay valid.
        let tokens = extract_tokens(r"path\\⟪M0⟫ and \⟪literal").unwrap();
        assert_eq!(tokens.get("⟪M0⟫"), Some(&1));
        let escaped_long = format!(
            r"<<<b:0>>>\n\⟪{} word {}",
            "a".repeat(7490),
            "b".repeat(100)
        );
        let escaped_long = escaped_long.replace(r"\n", "\n");
        for unit in scan(&escaped_long) {
            let chunk = &escaped_long[unit.start..unit.end];
            assert!(extract_tokens(chunk).is_ok(), "broken chunk: {chunk:?}");
        }
    }

    #[test]
    fn partial_edits_cannot_drop_or_duplicate_structural_breaks() {
        for header in ["", "<<<b:0:cell:0:0>>>\n"] {
            let old = format!("{header}First⟪B0⟫Second");
            let check = |new: &str| validate_prepared_replacement(&old, &format!("{header}{new}"));
            assert!(check("Primera⟪B0⟫Segunda").is_ok());
            assert!(check("Primera\nSegunda").is_err());
            assert!(check("Primera⟪B0⟫⟪B0⟫Segunda").is_err());
        }
    }

    #[test]
    fn prepared_replacement_checks_headers_and_tokens() {
        let old = "<<<b:0>>>\nIntro ⟪M0⟫\n\n<<<b:1>>>\nBody ⟪R0⟫";
        assert!(validate_prepared_replacement(
            old,
            "<<<b:0>>>\nIntroducción ⟪M0⟫\n\n<<<b:1>>>\nCuerpo ⟪R0⟫"
        )
        .is_ok());
        // Dropping a formula in a rewrite is allowed, inventing an unknown token is not.
        assert!(validate_prepared_replacement(
            old,
            "<<<b:0>>>\nPlain intro\n\n<<<b:1>>>\nPlain body"
        )
        .is_ok());
        assert!(validate_prepared_replacement(
            old,
            "<<<b:0>>>\nBad ⟪M9⟫\n\n<<<b:1>>>\nCuerpo ⟪R0⟫"
        )
        .is_err());
        // Missing a header is rejected.
        assert!(validate_prepared_replacement(old, "<<<b:0>>>\nOnly one").is_err());
    }
}
