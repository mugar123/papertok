//! TeX's accent commands as the letters Unicode has for them.

/// Each mark with its bases and, in the same order, the letters they make.
const COMPOSED: [(char, &str, &str); 13] = [
    ('\u{300}', "AEIOUaeiouNnıWwYy", "ÀÈÌÒÙàèìòùǸǹìẀẁỲỳ"),
    (
        '\u{301}',
        "AEIOUYaeiouyCcLlNnRrSsZzGgıKkMmPpWw",
        "ÁÉÍÓÚÝáéíóúýĆćĹĺŃńŔŕŚśŹźǴǵíḰḱḾḿṔṕẂẃ",
    ),
    (
        '\u{302}',
        "AEIOUaeiouCcGgHhJjSsWwYyıȷZz",
        "ÂÊÎÔÛâêîôûĈĉĜĝĤĥĴĵŜŝŴŵŶŷîĵẐẑ",
    ),
    ('\u{303}', "ANOanoIiUuEeVvYyı", "ÃÑÕãñõĨĩŨũẼẽṼṽỸỹĩ"),
    ('\u{304}', "AEIOUaeiouYyGgı", "ĀĒĪŌŪāēīōūȲȳḠḡī"),
    ('\u{306}', "AaEeGgIiOoUuı", "ĂăĔĕĞğĬĭŎŏŬŭĭ"),
    (
        '\u{307}',
        "CcEeGgIZzAaOoBbDdFfHhMmNnPpRrSsTtWwXxYyı",
        "ĊċĖėĠġİŻżȦȧȮȯḂḃḊḋḞḟḢḣṀṁṄṅṖṗṘṙṠṡṪṫẆẇẊẋẎẏi",
    ),
    ('\u{308}', "AEIOUaeiouyYıHhWwXxt", "ÄËÏÖÜäëïöüÿŸïḦḧẄẅẌẍẗ"),
    ('\u{30a}', "AaUuwy", "ÅåŮůẘẙ"),
    ('\u{30b}', "OoUu", "ŐőŰű"),
    (
        '\u{30c}',
        "CcDdEeLlNnRrSsTtZzAaIiOoUuGgKkjHhıȷ",
        "ČčĎďĚěĽľŇňŘřŠšŤťŽžǍǎǏǐǑǒǓǔǦǧǨǩǰȞȟǐǰ",
    ),
    (
        '\u{327}',
        "CcSsGgKkLlNnRrTtEeDdHh",
        "ÇçŞşĢģĶķĻļŅņŖŗŢţȨȩḐḑḨḩ",
    ),
    ('\u{328}', "AaEeIiUuOo", "ĄąĘęĮįŲųǪǫ"),
];

/// `base` with a combining `mark` over or under it.
pub(super) fn compose(base: char, mark: char) -> String {
    let found = COMPOSED
        .iter()
        .find(|(known, _, _)| *known == mark)
        .and_then(|(_, bases, letters)| {
            bases
                .chars()
                .zip(letters.chars())
                .find(|(known, _)| *known == base)
        });
    match found {
        Some((_, letter)) => letter.into(),
        None if base.is_alphanumeric() => {
            let base = match base {
                'ı' => 'i',
                'ȷ' => 'j',
                base => base,
            };
            [base, mark].iter().collect()
        }
        None => base.into(),
    }
}

/// The mark on its own, as `\^{}` prints it.
pub(super) fn alone(mark: char) -> &'static str {
    match mark {
        '\u{300}' => "`",
        '\u{301}' => "´",
        '\u{302}' => "^",
        '\u{303}' => "~",
        '\u{304}' => "¯",
        '\u{308}' => "¨",
        '\u{327}' => "¸",
        _ => "",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_base_has_its_letter() {
        for (mark, bases, letters) in COMPOSED {
            assert_eq!(bases.chars().count(), letters.chars().count(), "{mark:?}");
        }
    }

    #[test]
    fn letters_are_composed() {
        assert_eq!(compose('e', '\u{301}'), "\u{e9}");
        assert_eq!(compose('ı', '\u{301}'), "\u{ed}");
        assert_eq!(compose('c', '\u{30c}'), "\u{10d}");
        assert_eq!(compose('q', '\u{323}'), "q\u{323}");
        assert_eq!(compose('-', '\u{301}'), "-");
    }
}
