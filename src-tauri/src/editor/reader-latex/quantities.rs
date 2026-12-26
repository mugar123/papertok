//! siunitx quantities and mhchem formulas as plain mathematics.
use super::*;

/// Prefixes and units siunitx names. A unit of the paper's own prints its name.
const UNITS: [(&str, &str); 93] = [
    ("quecto", "q"),
    ("yocto", "y"),
    ("zepto", "z"),
    ("atto", "a"),
    ("femto", "f"),
    ("pico", "p"),
    ("nano", "n"),
    ("micro", "\\mu "),
    ("milli", "m"),
    ("centi", "c"),
    ("deci", "d"),
    ("hecto", "h"),
    ("kilo", "k"),
    ("mega", "M"),
    ("giga", "G"),
    ("tera", "T"),
    ("peta", "P"),
    ("exa", "E"),
    ("zetta", "Z"),
    ("meter", "m"),
    ("metre", "m"),
    ("gram", "g"),
    ("kilogram", "kg"),
    ("second", "s"),
    ("ampere", "A"),
    ("kelvin", "K"),
    ("mole", "mol"),
    ("candela", "cd"),
    ("becquerel", "Bq"),
    ("celsius", "{}^{\\circ}C"),
    ("degreeCelsius", "{}^{\\circ}C"),
    ("coulomb", "C"),
    ("farad", "F"),
    ("gray", "Gy"),
    ("hertz", "Hz"),
    ("henry", "H"),
    ("joule", "J"),
    ("lumen", "lm"),
    ("lux", "lx"),
    ("newton", "N"),
    ("ohm", "\\Omega "),
    ("pascal", "Pa"),
    ("radian", "rad"),
    ("siemens", "S"),
    ("sievert", "Sv"),
    ("steradian", "sr"),
    ("tesla", "T"),
    ("volt", "V"),
    ("watt", "W"),
    ("weber", "Wb"),
    ("day", "d"),
    ("hour", "h"),
    ("minute", "min"),
    ("liter", "L"),
    ("litre", "L"),
    ("tonne", "t"),
    ("hectare", "ha"),
    ("degree", "{}^{\\circ}"),
    ("arcminute", "'"),
    ("arcsecond", "''"),
    ("percent", "\\%"),
    ("electronvolt", "eV"),
    ("eV", "eV"),
    ("meV", "meV"),
    ("keV", "keV"),
    ("MeV", "MeV"),
    ("GeV", "GeV"),
    ("TeV", "TeV"),
    ("nm", "nm"),
    ("um", "\\mu m"),
    ("mm", "mm"),
    ("cm", "cm"),
    ("km", "km"),
    ("ms", "ms"),
    ("us", "\\mu s"),
    ("ns", "ns"),
    ("Hz", "Hz"),
    ("kHz", "kHz"),
    ("MHz", "MHz"),
    ("GHz", "GHz"),
    ("kg", "kg"),
    ("bar", "bar"),
    ("barn", "b"),
    ("angstrom", "\\text{Å}"),
    ("atomicmassunit", "u"),
    ("dalton", "Da"),
    ("bel", "B"),
    ("decibel", "dB"),
    ("byte", "B"),
    ("bit", "bit"),
    ("parsec", "pc"),
    ("astronomicalunit", "au"),
    ("molar", "M"),
];
const PREFIXES: usize = 19;

/// A number as siunitx takes it: `1.5e-3`, `2.3(1)`, `1 +- 0.2`, `3x10^4`.
fn number(text: &str) -> String {
    let mut out = String::new();
    let source: String = text
        .replace("\\pm", "±")
        .replace("+-", "±")
        .replace("\\times", "x")
        .replace("\\cdot", "x");
    let chars: Vec<char> = source
        .chars()
        .filter(|char| !char.is_whitespace())
        .collect();
    let numeric = chars.iter().any(char::is_ascii_digit);
    let mut at = 0;
    while at < chars.len() {
        let char = chars[at];
        match char {
            '±' => out.push_str("\\pm "),
            'x' if numeric => out.push_str("\\times "),
            'e' | 'E' | 'd' | 'D' if numeric => {
                let digits: String = chars[at + 1..]
                    .iter()
                    .take_while(|char| char.is_ascii_digit() || "+-.".contains(**char))
                    .collect();
                at += digits.chars().count();
                if !out.is_empty() {
                    out.push_str("\\times ");
                }
                out.push_str(&format!("10^{{{}}}", digits.trim_start_matches('+')));
            }
            char => out.push(char),
        }
        at += 1;
    }
    out
}

impl Converter<'_> {
    /// The TeX of a quantity command, with its arguments read.
    pub(super) fn quantity(&mut self, tok: Tok, command: Command) -> Result<String> {
        let name = self.name(tok).unwrap_or_else(|| "".into());
        if &*name == "qty" {
            // physics' \qty is a pair of delimiters.
            for (open, close, left, right) in [
                ('(', ')', "\\left(", "\\right)"),
                ('|', '|', "\\left|", "\\right|"),
            ] {
                if let Some(toks) = self.delimited(open, close)? {
                    let inner = self.source_text(&toks);
                    return Ok(format!("{left}{inner}{right}"));
                }
            }
        }
        self.optional()?;
        let first = self.argument()?;
        Ok(match command {
            Command::Chemistry => chemistry(&self.source_text(&first)),
            Command::Unit => self.unit(&first),
            Command::Number if &*name == "ang" => {
                let text = self.source_text(&first);
                let marks = ["^{\\circ}", "'", "''"];
                text.split(';')
                    .zip(marks)
                    .filter(|(part, _)| !part.trim().is_empty())
                    .map(|(part, mark)| format!("{}{mark}", number(part)))
                    .collect()
            }
            Command::Number => {
                let low = number(&self.source_text(&first));
                if &*name == "numrange" {
                    let high = self.argument()?;
                    format!("{low}\\text{{ to }}{}", number(&self.source_text(&high)))
                } else {
                    low
                }
            }
            Command::QuantityRange => {
                let high = self.argument()?;
                let unit = self.argument()?;
                format!(
                    "{}\\text{{ to }}{}\\,{}",
                    number(&self.source_text(&first)),
                    number(&self.source_text(&high)),
                    self.unit(&unit)
                )
            }
            _ => {
                let amount = number(&self.source_text(&first));
                self.optional()?;
                self.skip_spaces()?;
                if self.peek()? != Tok::Open {
                    return Ok(amount);
                }
                let unit = self.argument()?;
                let unit = self.unit(&unit);
                let close = unit.starts_with("\\mathrm{{}^{\\circ}}") || unit.is_empty();
                format!("{amount}{}{unit}", if close { "" } else { "\\," })
            }
        })
    }

    /// `\kilo\meter\per\second\squared` or `km/s^2`.
    fn unit(&self, toks: &[Tok]) -> String {
        let mut out = String::new();
        let mut per = false;
        let mut prefix = String::new();
        let mut before = "";
        let mut toks = toks.iter().peekable();
        // The power of the last unit, so that `\squared` after `\per\second` gives -2.
        let mut last: Option<(usize, bool)> = None;
        while let Some(tok) = toks.next() {
            let Some(name) = self.name(*tok) else {
                match tok {
                    Tok::Char('.') | Tok::Tilde => out.push_str("\\,"),
                    Tok::Char(char) => out.push(*char),
                    Tok::Sup => out.push('^'),
                    Tok::Sub => out.push('_'),
                    Tok::Open => out.push('{'),
                    Tok::Close => out.push('}'),
                    _ => {}
                }
                continue;
            };
            let power = match &*name {
                "per" => {
                    per = true;
                    continue;
                }
                "square" | "cubic" => {
                    before = if &*name == "square" { "2" } else { "3" };
                    continue;
                }
                "squared" => "2".to_owned(),
                "cubed" => "3".to_owned(),
                "tothe" | "raiseto" => {
                    let mut text = String::new();
                    if toks.next_if(|tok| **tok == Tok::Open).is_some() {
                        for tok in toks.by_ref() {
                            match tok {
                                Tok::Char(char) => text.push(*char),
                                Tok::Close => break,
                                _ => {}
                            }
                        }
                    } else if let Some(Tok::Char(char)) = toks.next() {
                        text.push(*char);
                    }
                    text
                }
                "," | "cdot" | " " => {
                    out.push_str("\\,");
                    continue;
                }
                name => {
                    let known = UNITS.iter().position(|(known, _)| *known == name);
                    let shown = known.map_or(name, |at| UNITS[at].1);
                    prefix.push_str(shown);
                    if known.is_some_and(|at| at < PREFIXES) {
                        continue;
                    }
                    if !out.is_empty() && !out.ends_with("\\,") {
                        out.push_str("\\,");
                    }
                    out.push_str(&prefix);
                    prefix.clear();
                    last = Some((out.len(), per));
                    if per || !before.is_empty() {
                        let sign = if per { "-" } else { "" };
                        let power = if before.is_empty() { "1" } else { before };
                        out.push_str(&format!("^{{{sign}{power}}}"));
                    }
                    before = "";
                    per = false;
                    continue;
                }
            };
            if let Some((end, per)) = last {
                out.truncate(end);
                let sign = if per { "-" } else { "" };
                out.push_str(&format!("^{{{sign}{power}}}"));
            }
        }
        out.push_str(&prefix);
        if out.is_empty() {
            return out;
        }
        format!("\\mathrm{{{out}}}")
    }
}

/// `2 H2 + O2 -> 2 H2O`, `SO4^2-`, `^{13}C`, as mhchem reads them.
fn chemistry(source: &str) -> String {
    let chars: Vec<char> = source.chars().collect();
    let mut out = String::new();
    let mut letters = String::new();
    let flush = |letters: &mut String, out: &mut String| {
        if !letters.is_empty() {
            out.push_str(&format!("\\mathrm{{{letters}}}"));
            letters.clear();
        }
    };
    let rest = |at: usize| chars[at.min(chars.len())..].iter().collect::<String>();
    let mut at = 0;
    while at < chars.len() {
        let char = chars[at];
        let previous = at.checked_sub(1).map(|at| chars[at]);
        if char == '$' {
            // Mathematics inside the formula stays as it is.
            flush(&mut letters, &mut out);
            at += 1;
            while at < chars.len() && chars[at] != '$' {
                out.push(chars[at]);
                at += 1;
            }
            at += 1;
            continue;
        }
        let arrow = [
            ("<=>", "\\rightleftharpoons "),
            ("<->", "\\leftrightarrow "),
            ("->", "\\rightarrow "),
            ("<-", "\\leftarrow "),
        ]
        .into_iter()
        .find(|(arrow, _)| {
            arrow
                .chars()
                .enumerate()
                .all(|(offset, char)| chars.get(at + offset) == Some(&char))
        });
        if let Some((arrow, tex)) = arrow {
            flush(&mut letters, &mut out);
            at += arrow.len();
            // `->[above][below]`
            if chars.get(at) == Some(&'[') && arrow == "->" {
                let end = rest(at).find(']').unwrap_or(0);
                let above: String = chars[at + 1..].iter().take(end.saturating_sub(1)).collect();
                if above.is_ascii() && end > 0 {
                    out.push_str(&format!("\\xrightarrow{{{}}}", chemistry(&above)));
                    at += end + 1;
                    continue;
                }
            }
            out.push_str(tex);
            continue;
        }
        match char {
            'a'..='z' | 'A'..='Z' => letters.push(char),
            '0'..='9' => {
                flush(&mut letters, &mut out);
                let digits: String = chars[at..]
                    .iter()
                    .take_while(|char| char.is_ascii_digit() || **char == '.')
                    .collect();
                at += digits.len() - 1;
                let after_atom =
                    previous.is_some_and(|char| char.is_ascii_alphabetic() || ")]}".contains(char));
                if after_atom {
                    out.push_str(&format!("_{{{digits}}}"));
                } else {
                    out.push_str(&digits);
                    out.push_str("\\,");
                }
            }
            '^' | '_' => {
                flush(&mut letters, &mut out);
                out.push(char);
                at += 1;
                if chars.get(at) == Some(&'{') {
                    while at < chars.len() && chars[at] != '}' {
                        out.push(chars[at]);
                        at += 1;
                    }
                    out.push('}');
                } else {
                    let script: String = chars[at..]
                        .iter()
                        .take_while(|char| char.is_ascii_digit() || "+-".contains(**char))
                        .collect();
                    at += script.len();
                    out.push_str(&format!("{{{script}}}"));
                    at = at.saturating_sub(1);
                }
            }
            '+' | '-' => {
                flush(&mut letters, &mut out);
                let charge = previous.is_some_and(|char| !char.is_whitespace())
                    && chars
                        .get(at + 1)
                        .is_none_or(|char| !char.is_ascii_alphanumeric());
                if charge {
                    out.push_str(&format!("^{{{char}}}"));
                } else {
                    out.push(char);
                }
            }
            '\\' => {
                flush(&mut letters, &mut out);
                let name: String = chars[at + 1..]
                    .iter()
                    .take_while(|char| char.is_ascii_alphabetic())
                    .collect();
                at += name.len();
                out.push('\\');
                out.push_str(&name);
                out.push(' ');
            }
            '*' | '.' => {
                flush(&mut letters, &mut out);
                out.push_str("\\cdot ");
            }
            ' ' | '~' => {
                flush(&mut letters, &mut out);
                out.push_str("\\,");
            }
            '#' => {
                flush(&mut letters, &mut out);
                out.push_str("\\equiv ");
            }
            '{' | '}' => {}
            char => {
                flush(&mut letters, &mut out);
                out.push(char);
            }
        }
        at += 1;
    }
    flush(&mut letters, &mut out);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_read_as_siunitx_reads_them() {
        assert_eq!(number("1.5e-3"), "1.5\\times 10^{-3}");
        assert_eq!(number("2.0 +- 0.1"), "2.0\\pm 0.1");
        assert_eq!(number("e5"), "10^{5}");
        assert_eq!(number("n"), "n");
    }

    #[test]
    fn chemistry_sets_indices_charges_and_arrows() {
        assert_eq!(chemistry("H2O"), "\\mathrm{H}_{2}\\mathrm{O}");
        assert_eq!(chemistry("SO4^2-"), "\\mathrm{SO}_{4}^{2-}");
        assert_eq!(chemistry("Na+"), "\\mathrm{Na}^{+}");
        assert_eq!(
            chemistry("A -> B"),
            "\\mathrm{A}\\,\\rightarrow \\,\\mathrm{B}"
        );
    }
}
