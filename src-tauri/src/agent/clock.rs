//! ISO instants without a date dependency: the bridge only ever formats UTC.

use std::time::{SystemTime, UNIX_EPOCH};

const DAY: i64 = 86_400;
/// 9999-12-31T23:59:59Z, the last instant with a four-digit year.
const LAST_SECOND: i64 = 253_402_300_799;

/// Howard Hinnant's `civil_from_days`, for days since 1970-01-01.
fn civil(days: i64) -> (i64, i64, i64) {
    let shifted = days + 719_468;
    let era = shifted.div_euclid(146_097);
    let day_of_era = shifted.rem_euclid(146_097);
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let shifted_month = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * shifted_month + 2) / 5 + 1;
    let month = if shifted_month < 10 {
        shifted_month + 3
    } else {
        shifted_month - 9
    };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

fn date_and_time(seconds: i64) -> String {
    let (year, month, day) = civil(seconds.div_euclid(DAY));
    let second_of_day = seconds.rem_euclid(DAY);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}",
        second_of_day / 3_600,
        second_of_day % 3_600 / 60,
        second_of_day % 60
    )
}

/// An agent's Unix timestamp as an ISO instant. A value no real reset time
/// could have is reported as unknown rather than formatted.
pub(crate) fn iso_from_unix(seconds: i64) -> Option<String> {
    (0..=LAST_SECOND)
        .contains(&seconds)
        .then(|| format!("{}Z", date_and_time(seconds)))
}

/// An agent's own ISO instant, checked and cut to whole seconds:
/// `2026-11-27T19:00:00.817890+00:00` becomes `2026-11-27T19:00:00Z`. Not
/// every `Date` parser accepts six fractional digits.
pub(crate) fn iso_from_text(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let shaped = bytes.len() >= 20
        && bytes[..19]
            .iter()
            .enumerate()
            .all(|(index, byte)| match index {
                4 | 7 => *byte == b'-',
                10 => *byte == b'T',
                13 | 16 => *byte == b':',
                _ => byte.is_ascii_digit(),
            });
    if !shaped {
        return None;
    }
    let zone = match text[19..].strip_prefix('.') {
        Some(fraction) => fraction.trim_start_matches(|c: char| c.is_ascii_digit()),
        None => &text[19..],
    };
    let offset = zone.as_bytes();
    let utc = matches!(zone, "Z" | "+00:00" | "-00:00");
    let other = offset.len() == 6
        && matches!(offset[0], b'+' | b'-')
        && offset[3] == b':'
        && [1, 2, 4, 5]
            .iter()
            .all(|index| offset[*index].is_ascii_digit());
    match (utc, other) {
        (true, _) => Some(format!("{}Z", &text[..19])),
        (false, true) => Some(format!("{}{zone}", &text[..19])),
        _ => None,
    }
}

/// The shape of JavaScript's `toISOString`, so timestamps written here and in
/// the webview sort together as text.
pub(crate) fn now_iso() -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let seconds = i64::try_from(now.as_secs()).map_or(LAST_SECOND, |all| all.min(LAST_SECOND));
    format!("{}.{:03}Z", date_and_time(seconds), now.subsec_millis())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unix_seconds_become_utc_instants() {
        assert_eq!(iso_from_unix(0).as_deref(), Some("1970-01-01T00:00:00Z"));
        assert_eq!(
            iso_from_unix(951_782_400).as_deref(),
            Some("2000-02-29T00:00:00Z")
        );
        assert_eq!(
            iso_from_unix(1_795_806_000).as_deref(),
            Some("2026-11-27T19:00:00Z")
        );
        assert_eq!(
            iso_from_unix(1_796_204_350).as_deref(),
            Some("2026-12-02T09:39:10Z")
        );
        assert_eq!(
            iso_from_unix(LAST_SECOND).as_deref(),
            Some("9999-12-31T23:59:59Z")
        );
        assert_eq!(iso_from_unix(-1), None);
        assert_eq!(iso_from_unix(LAST_SECOND + 1), None);
    }

    #[test]
    fn an_agents_instant_is_checked_and_cut_to_seconds() {
        let cases = [
            (
                "2026-11-27T19:00:00.817890+00:00",
                Some("2026-11-27T19:00:00Z"),
            ),
            ("2026-11-27T19:00:00Z", Some("2026-11-27T19:00:00Z")),
            ("2026-11-27T19:00:00.5Z", Some("2026-11-27T19:00:00Z")),
            (
                "2026-11-27T20:00:00+01:00",
                Some("2026-11-27T20:00:00+01:00"),
            ),
            ("2026-11-27T19:00:00", None),
            ("2026-11-27 19:00:00Z", None),
            ("Nov 27 at 8pm", None),
            ("2026-11-27T19:00:00+0100", None),
            ("2026-11-27T19:00:0012Z", None),
            ("2026-11-27T19:00:00Zé", None),
            ("", None),
        ];
        for (text, expected) in cases {
            assert_eq!(iso_from_text(text).as_deref(), expected, "{text}");
        }
    }

    #[test]
    fn now_has_the_javascript_shape() {
        let now = now_iso();
        assert_eq!(now.len(), "2026-11-26T10:00:00.000Z".len());
        assert!(now.ends_with('Z') && now.as_bytes()[19] == b'.');
    }
}
