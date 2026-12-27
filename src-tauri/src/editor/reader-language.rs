use super::*;

#[cfg(target_os = "macos")]
#[link(name = "NaturalLanguage", kind = "framework")]
extern "C" {}

pub(super) fn detect(texts: &[String]) -> Result<Vec<Option<String>>> {
    if texts.len() > 64 || texts.iter().any(|text| text.chars().count() > 2500) {
        return Err("Language detection accepts at most 64 passages of 2,500 characters.".into());
    }
    Ok(texts
        .iter()
        .map(|text| (!text.trim().is_empty()).then(|| dominant(text)).flatten())
        .collect())
}

#[cfg(target_os = "macos")]
fn dominant(text: &str) -> Option<String> {
    use objc2::{class, msg_send, rc::Retained};
    use objc2_foundation::NSString;
    let text = NSString::from_str(text);
    // Apple's recognizer runs locally and does not retain the document between calls.
    let language: Option<Retained<NSString>> =
        unsafe { msg_send![class!(NLLanguageRecognizer), dominantLanguageForString: &*text] };
    language
        .map(|language| language.to_string())
        .filter(|language| language != "und")
}

/// The passage's language as the ISO 639-1 code a document marks it with. A guess the
/// recognizer does not stand behind, as on a short heading, stays unknown.
#[cfg(not(target_os = "macos"))]
fn dominant(text: &str) -> Option<String> {
    use whatlang::Lang;
    let found = whatlang::detect(text).filter(whatlang::Info::is_reliable)?;
    let code = match found.lang() {
        Lang::Afr => "af",
        Lang::Aka => "ak",
        Lang::Amh => "am",
        Lang::Ara => "ar",
        Lang::Aze => "az",
        Lang::Bel => "be",
        Lang::Ben => "bn",
        Lang::Bul => "bg",
        Lang::Cat => "ca",
        Lang::Ces => "cs",
        Lang::Cmn => "zh",
        Lang::Dan => "da",
        Lang::Deu => "de",
        Lang::Ell => "el",
        Lang::Eng => "en",
        Lang::Epo => "eo",
        Lang::Est => "et",
        Lang::Fin => "fi",
        Lang::Fra => "fr",
        Lang::Guj => "gu",
        Lang::Heb => "he",
        Lang::Hin => "hi",
        Lang::Hrv => "hr",
        Lang::Hun => "hu",
        Lang::Hye => "hy",
        Lang::Ind => "id",
        Lang::Ita => "it",
        Lang::Jav => "jv",
        Lang::Jpn => "ja",
        Lang::Kan => "kn",
        Lang::Kat => "ka",
        Lang::Khm => "km",
        Lang::Kor => "ko",
        Lang::Lat => "la",
        Lang::Lav => "lv",
        Lang::Lit => "lt",
        Lang::Mal => "ml",
        Lang::Mar => "mr",
        Lang::Mkd => "mk",
        Lang::Mya => "my",
        Lang::Nep => "ne",
        Lang::Nld => "nl",
        Lang::Nob => "nb",
        Lang::Ori => "or",
        Lang::Pan => "pa",
        Lang::Pes => "fa",
        Lang::Pol => "pl",
        Lang::Por => "pt",
        Lang::Ron => "ro",
        Lang::Rus => "ru",
        Lang::Sin => "si",
        Lang::Slk => "sk",
        Lang::Slv => "sl",
        Lang::Sna => "sn",
        Lang::Spa => "es",
        Lang::Srp => "sr",
        Lang::Swe => "sv",
        Lang::Tam => "ta",
        Lang::Tel => "te",
        Lang::Tgl => "tl",
        Lang::Tha => "th",
        Lang::Tuk => "tk",
        Lang::Tur => "tr",
        Lang::Ukr => "uk",
        Lang::Urd => "ur",
        Lang::Uzb => "uz",
        Lang::Vie => "vi",
        Lang::Yid => "yi",
        Lang::Zul => "zu",
    };
    Some(code.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identifies_each_passage_locally_without_borrowing_another_passages_language() {
        let texts = [
            "The experiment measures the relationship between temperature and pressure. We compare these observations with the predictions of the model.",
            "El experimento mide la relación entre la temperatura y la presión. Comparamos estas observaciones con las predicciones del modelo.",
            "L'expérience mesure la relation entre la température et la pression. Nous comparons ces observations avec les prédictions du modèle.",
            "",
        ].map(str::to_string);
        assert_eq!(
            detect(&texts).unwrap(),
            [
                Some("en".into()),
                Some("es".into()),
                Some("fr".into()),
                None
            ]
        );
        assert!(detect(&vec![String::new(); 65]).is_err());
        assert!(detect(&["a".repeat(2501)]).is_err());
    }
}
