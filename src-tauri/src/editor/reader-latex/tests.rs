//! Conversions of the synthetic papers in `fixtures/` and of short sources written here.
//! The expected values are what the printed page shows.
use super::*;
use serde_json::Value;
use std::{cell::Cell, io::Write as _};

fn never() -> bool {
    false
}

/// A valid PNG of one colour.
fn png(width: u32, height: u32) -> Vec<u8> {
    fn chunk(out: &mut Vec<u8>, kind: &[u8; 4], data: &[u8]) {
        out.extend((data.len() as u32).to_be_bytes());
        let mut crc = flate2::Crc::new();
        crc.update(kind);
        crc.update(data);
        out.extend(kind);
        out.extend(data);
        out.extend(crc.sum().to_be_bytes());
    }
    let mut header = Vec::new();
    header.extend(width.to_be_bytes());
    header.extend(height.to_be_bytes());
    header.extend([8, 0, 0, 0, 0]);
    let mut pixels = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
    for _ in 0..height {
        pixels.write_all(&vec![0; width as usize + 1]).unwrap();
    }
    let mut out = b"\x89PNG\r\n\x1a\n".to_vec();
    chunk(&mut out, b"IHDR", &header);
    chunk(&mut out, b"IDAT", &pixels.finish().unwrap());
    chunk(&mut out, b"IEND", b"");
    out
}

const PDF: &[u8] = b"%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n";

fn write(folder: &Path, path: &str, bytes: &[u8]) {
    let path = folder.join(path);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, bytes).unwrap();
}

fn copy(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), target).unwrap();
        }
    }
}

/// A project folder holding only what a test writes into it.
fn folder(sources: &[(&str, &str)]) -> source::Staging {
    let project = source::Staging::new(&std::env::temp_dir()).unwrap();
    for (path, text) in sources {
        write(project.path(), path, text.as_bytes());
    }
    project
}

/// A private copy of one fixture.
fn fixture(name: &str) -> source::Staging {
    let project = folder(&[]);
    copy(&fixture_path(name), project.path());
    project
}

fn fixture_path(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("src/editor/reader-latex/fixtures")
        .join(name)
}

struct Doc {
    json: Value,
    assets: Vec<Asset>,
}

fn read(project: &Path, document: &str) -> Doc {
    let converted = convert(project, document, &NoDrawings, &never)
        .unwrap_or_else(|failure| panic!("{}", failure.message));
    Doc {
        json: converted.full_text,
        assets: converted.assets,
    }
}

/// Converts an article with this body.
fn body(tex: &str) -> Doc {
    article("", tex)
}

fn article(preamble: &str, tex: &str) -> Doc {
    let source = format!(
        "\\documentclass{{article}}\n{preamble}\n\\begin{{document}}\n{tex}\n\\end{{document}}\n"
    );
    read(folder(&[("main.tex", &source)]).path(), "main.tex")
}

/// Inline content as text: `~` for a space that keeps its line, `$tex$` for mathematics,
/// `[target|text]` for a reference, `*strong*`, `_em_` and `` `code` ``.
fn inline(value: &Value) -> String {
    let mut out = String::new();
    for item in value.as_array().unwrap() {
        let children = || inline(&item["children"]);
        match item["t"].as_str().unwrap() {
            "text" => out.push_str(&item["text"].as_str().unwrap().replace('\u{a0}', "~")),
            "break" => out.push('\n'),
            "math" => out.push_str(&format!("${}$", item["tex"].as_str().unwrap())),
            "ref" => out.push_str(&format!(
                "[{}|{}]",
                item["target"].as_str().unwrap(),
                children()
            )),
            "link" => out.push_str(&format!(
                "<{}|{}>",
                item["href"].as_str().unwrap(),
                children()
            )),
            "strong" => out.push_str(&format!("*{}*", children())),
            "em" => out.push_str(&format!("_{}_", children())),
            "code" => out.push_str(&format!("`{}`", children())),
            "sup" => out.push_str(&format!("^{}", children())),
            _ => out.push_str(&children()),
        }
    }
    out
}

impl Doc {
    fn blocks(&self, kind: &str) -> Vec<&Value> {
        self.json["body"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|block| block["t"] == kind)
            .collect()
    }

    fn title(&self) -> String {
        inline(&self.json["title"]["children"])
    }

    fn abstract_(&self) -> Vec<String> {
        let blocks = self.json["abstract"].as_array().unwrap();
        blocks.iter().map(|b| inline(&b["children"])).collect()
    }

    fn paragraphs(&self) -> Vec<String> {
        let blocks = self.blocks("p");
        blocks.iter().map(|b| inline(&b["children"])).collect()
    }

    /// The one paragraph that holds `text`.
    fn paragraph(&self, text: &str) -> String {
        let found: Vec<_> = self
            .paragraphs()
            .into_iter()
            .filter(|paragraph| paragraph.contains(text))
            .collect();
        assert_eq!(found.len(), 1, "{text:?} in {:#?}", self.paragraphs());
        found.into_iter().next().unwrap()
    }

    /// Level, number and text of each heading.
    fn headings(&self) -> Vec<(u64, String, String)> {
        let blocks = self.blocks("heading");
        blocks
            .iter()
            .map(|block| {
                (
                    block["level"].as_u64().unwrap(),
                    block["label"].as_str().unwrap_or("").to_owned(),
                    inline(&block["children"]),
                )
            })
            .collect()
    }

    /// Number and TeX of each display.
    fn equations(&self) -> Vec<(String, String)> {
        let blocks = self.blocks("equation");
        blocks
            .iter()
            .map(|block| {
                (
                    block["label"].as_str().unwrap_or("").to_owned(),
                    block["tex"].as_str().unwrap().to_owned(),
                )
            })
            .collect()
    }

    fn notes(&self) -> Vec<String> {
        let notes = self.json["notes"].as_array().unwrap();
        notes.iter().map(|note| inline(&note["content"])).collect()
    }

    fn reference(&self, id: &str) -> &Value {
        let references = self.json["references"].as_array().unwrap();
        references
            .iter()
            .find(|reference| reference["id"] == id)
            .unwrap_or_else(|| panic!("no {id} in {references:#?}"))
    }

    fn issues(&self) -> &Vec<Value> {
        self.json["readingIssues"].as_array().unwrap()
    }
}

/// The rows of a table: text, with `#` before a header and `<columns,rows>` before a span.
fn rows(table: &Value) -> Vec<Vec<String>> {
    let cell = |cell: &Value| {
        let mut text = String::new();
        if cell["header"] == true {
            text.push('#');
        }
        let (columns, rows) = (&cell["colSpan"], &cell["rowSpan"]);
        if columns != 1 || rows != 1 {
            text.push_str(&format!("<{columns},{rows}>"));
        }
        text + &inline(&cell["content"])
    };
    let rows = table["rows"].as_array().unwrap();
    rows.iter()
        .map(|row| row.as_array().unwrap().iter().map(cell).collect())
        .collect()
}

fn strings(values: &[&str]) -> Vec<String> {
    values.iter().map(|value| value.to_string()).collect()
}

fn heading(level: u64, label: &str, text: &str) -> (u64, String, String) {
    (level, label.into(), text.into())
}

#[test]
fn a_revtex_article_keeps_its_structure() {
    let project = fixture("revtex");
    let image = png(3, 2);
    write(project.path(), "figures/bands.png", &image);
    let doc = read(project.path(), "main.tex");

    assert_eq!(doc.title(), "Synthetic spin waves in a _toy_ lattice");
    assert_eq!(
        doc.abstract_(),
        ["We compute the spin-wave gap $\\Delta$ of a toy lattice and find $\\Delta= 2.5~\\mathrm{meV}$."]
    );
    assert_eq!(
        doc.json["affiliations"],
        serde_json::json!([
            "Department of Invented Physics, Example University",
            "Institute of Placeholders, Sampleton"
        ])
    );
    assert_eq!(
        doc.headings(),
        [
            heading(2, "I.", "Introduction"),
            heading(2, "II.", "Model"),
            heading(2, "", "Acknowledgments"),
        ]
    );
    // The author's \ket and \vk are written out.
    let introduction = doc.paragraph("ground state");
    assert!(
        introduction.contains("$\\left|\\psi\\right\\rangle$"),
        "{introduction}"
    );
    assert!(
        introduction.starts_with(
            "Spin waves were proposed in Ref.~[[ref-bloch30|1]] and measured later~[[ref-neel48|2]"
        ),
        "{introduction}"
    );
    let equations = doc.equations();
    assert_eq!(equations.len(), 2, "{equations:#?}");
    assert_eq!(equations[0].0, "(1)");
    assert_eq!(
        equations[0].1,
        "H = -J \\sum_{\\langle i,j \\rangle} \\bm{S}_i \\cdot\\bm{S}_j ,"
    );
    assert_eq!(equations[1].0, "(2)");
    assert!(equations[1].1.starts_with("\\begin{aligned}"));
    assert!(equations[1].1.contains("\\Delta(\\bm{k}) &= 2 J S"));

    let figure = doc.blocks("figure")[0];
    assert_eq!(figure["label"], "Figure 1");
    let name = format!("{}.png", digest(&image));
    assert_eq!(figure["images"][0]["src"], format!("papertok-asset:{name}"));
    assert_eq!(figure["images"][0]["width"], 3);
    assert_eq!(figure["images"][0]["height"], 2);
    assert_eq!(doc.assets.len(), 1);
    assert_eq!(doc.assets[0].name, name);
    assert_eq!(doc.assets[0].mime_type, "image/png");
    assert_eq!(doc.assets[0].bytes, image.len() as u64);
    assert_eq!(fs::read(&doc.assets[0].file).unwrap(), image);

    assert_eq!(
        rows(doc.blocks("table")[0]),
        [
            strings(&["#Lattice", "#$\\Delta$ (meV)"]),
            strings(&["Square", "2.5"]),
            strings(&["Kagome", "0.4"]),
        ]
    );
    let neel = doc.reference("ref-neel48");
    assert_eq!(neel["label"], "2");
    assert_eq!(neel["text"], "L. Néel, Ann. Phys. 12, 137 (1948).");
    assert_eq!(neel["year"], "1948");
    assert_eq!(doc.json["conversionErrors"], 0);
    assert!(doc.issues().is_empty(), "{:?}", doc.issues());
}

#[test]
fn an_aastex_article_cites_by_author_and_year() {
    let project = fixture("aastex");
    write(project.path(), "lightcurve.png", &png(4, 4));
    let doc = read(project.path(), "main.tex");

    assert_eq!(
        doc.title(),
        "Two Invented Planets Around a Placeholder Star"
    );
    assert_eq!(doc.headings()[0], heading(2, "1.", "Introduction"));
    let introduction = doc.paragraph("Transits are common");
    assert!(
        introduction.starts_with("Transits are common ([ref-mayor95|Mayor & Queloz 1995]). "),
        "{introduction}"
    );
    assert!(
        introduction.contains("[ref-charbonneau00|Charbonneau et al. (2000)] observed one at 3″."),
        "{introduction}"
    );
    assert!(introduction.contains("Table~[tab-1|1]"), "{introduction}");
    assert!(introduction.contains("§[sec-2|2]"), "{introduction}");
    assert_eq!(
        rows(doc.blocks("table")[0]),
        [
            strings(&["#Planet", "#Period", "#Radius"]),
            strings(&["#", "#(days)", "#($R_\\oplus$)"]),
            strings(&["b", "3.1", "1.2"]),
            strings(&["c", "9.7", "2.4^a"]),
        ]
    );
    assert!(doc.notes()[0].contains("The cleaning code is invented."));
    let astropy = doc.reference("ref-astropy13");
    assert_eq!(astropy["doi"], "10.1000/synthetic.558");
    assert_eq!(astropy["year"], "2013");
    assert!(doc.headings().contains(&heading(2, "", "Acknowledgments")));
}

#[test]
fn a_neurips_article_keeps_panels_lists_and_clever_references() {
    let project = fixture("neurips");
    write(project.path(), "plots/speed.pdf", PDF);
    write(project.path(), "plots/accuracy.png", &png(5, 4));
    let doc = read(project.path(), "main.tex");

    assert_eq!(
        doc.title(),
        "ToyNet: An Invented Network for Placeholder Tasks"
    );
    assert_eq!(
        doc.abstract_(),
        ["We present ToyNet, which is *2$\\times$* faster than an invented baseline."]
    );
    let list = doc.blocks("list")[0];
    assert_eq!(list["ordered"], false);
    assert_eq!(
        inline(&list["items"][0]),
        "A method, ToyNet, described in [sec-2|Section~2]."
    );
    let nested = &list["itemBlocks"][1][1];
    assert_eq!(nested["t"], "list");
    assert_eq!(nested["ordered"], true);
    assert_eq!(inline(&nested["items"][1]), "accuracy.");

    assert_eq!(doc.equations()[0].0, "(1)");
    assert!(
        doc.equations()[0]
            .1
            .contains("\\operatorname*{arg\\,min}_{\\theta}"),
        "{:?}",
        doc.equations()
    );
    let method = doc.paragraph("is minimised by");
    assert!(
        method.starts_with("[eq-1|Equation~(1)] is minimised by [sec-3|Algorithm~1], and "),
        "{method}"
    );
    assert!(
        method.contains("|Fig.~1]") && method.contains("[tab-1|Table~1]"),
        "{method}"
    );
    assert!(doc
        .paragraph("Each step costs")
        .contains("$0.10 and 5% of the budget."));

    let figure = doc
        .blocks("figure")
        .into_iter()
        .find(|figure| figure["label"] == "Figure 1")
        .unwrap();
    assert_eq!(inline(&figure["caption"]), "Results of ToyNet.");
    let images = figure["images"].as_array().unwrap();
    assert_eq!(images.len(), 2);
    assert_eq!(images[0]["mimeType"], "application/pdf");
    assert_eq!(images[0]["label"], "(a)");
    assert_eq!(inline(&images[0]["caption"]), "Speed.");
    assert_eq!(images[1]["label"], "(b)");
    assert_eq!(images[1]["width"], 5);
    let accuracy = doc.paragraph("accuracy improves");
    assert!(accuracy.contains("|Fig.~1b]"), "{accuracy}");
    let asset = doc
        .assets
        .iter()
        .find(|asset| asset.mime_type == "application/pdf")
        .unwrap();
    assert_eq!(asset.name, format!("{}.pdf", digest(PDF)));

    let vaswani = doc.reference("ref-vaswani2017");
    assert_eq!(vaswani["url"], "https://example.org/attention");
    assert!(doc.paragraph("Networks are large").starts_with(
        "Networks are large~([ref-vaswani2017|Vaswani et al., 2017]); [ref-he2016|He et al. (2016)] made them deep."
    ));
    assert_eq!(doc.headings().last().unwrap(), &heading(2, "A", "Proofs"));
    assert!(doc
        .paragraph("holds the proofs")
        .contains("Appendix~A] holds the proofs."));
}

#[test]
fn an_icml_article_keeps_its_theorems_proof_and_code() {
    let doc = read(fixture("icml").path(), "main.tex");
    assert_eq!(doc.title(), "Invented Bounds for Sample Policies");
    assert_eq!(
        doc.abstract_(),
        ["We bound the regret of an invented policy."]
    );
    assert_eq!(doc.headings()[1], heading(2, "2.", "Bounds"));
    assert_eq!(
        doc.paragraph("The regret is at most"),
        "*Theorem 2.1 (Regret).* The regret is at most $\\sqrt{T}$."
    );
    assert!(doc.paragraph("loses at most").starts_with("*Lemma 2.2.* "));
    let proof = doc.paragraph("Combine");
    assert!(
        proof.contains("Theorem~[") && proof.contains("|2.1]"),
        "{proof}"
    );
    assert_eq!(doc.equations()[0].1, "\\sum_{t=1}^{T} 1 = T .");
    assert_eq!(doc.paragraph("The policy."), "*Listing 1* The policy.");
    // Spaces that count keep their width.
    assert_eq!(
        doc.paragraph("def act"),
        "`def act(x):\n~~~~return max(x) ~# greedy`"
    );
    let lai = doc.reference("ref-lai85");
    assert_eq!(lai["year"], "1985");
    assert!(doc
        .paragraph("Regret grows")
        .contains("([ref-lai85|Lai & Robbins, 1985])"));
}

#[test]
fn an_amsart_article_expands_the_macros_of_its_formulas() {
    let doc = read(fixture("amsart-macros").path(), "main.tex");
    assert_eq!(doc.title(), "Invented norms on lattices");
    assert_eq!(
        doc.abstract_(),
        ["We study $\\lVert x \\rVert_{2}$ on $\\mathbb{Z}^n$."]
    );
    assert_eq!(
        doc.paragraph("The _toy norm_"),
        "*Definition 1.* The _toy norm_ is $\\lVert x \\rVert_{1}$."
    );
    let theorem = doc.paragraph("is finite");
    assert!(theorem.starts_with("*Theorem 2 (Example).* "), "{theorem}");
    assert!(
        theorem.contains(
            "$\\left\\{ x \\in\\mathbb{Z}^n \\mid\\lVert x \\rVert_{2} < \\varepsilon \\right\\}$"
        ),
        "{theorem}"
    );
    let equations = doc.equations();
    assert_eq!(equations.len(), 1);
    assert_eq!(equations[0].0, "(∗)");
    assert_eq!(equations[0].1, "\\operatorname{rank}(A) = \\frac{n}{2}");
    assert!(doc.paragraph("Proof of Theorem").contains("|2]"));
    assert!(doc.paragraph("is sharp").contains("|(∗)]"));
    assert!(doc.paragraph("must not hang").starts_with("A loop such as"));
    // A macro that expands to itself is the one thing here that cannot be read.
    assert!(!doc.json.to_string().contains("loopa"));
}

#[test]
fn tables_keep_their_spans_headers_and_rows() {
    let doc = read(fixture("tables").path(), "main.tex");
    let tables = doc.blocks("table");
    assert_eq!(tables.len(), 4);
    assert_eq!(tables[0]["label"], "Table 1");
    assert_eq!(inline(&tables[0]["caption"]), "Scores by model.");
    assert_eq!(
        rows(tables[0]),
        [
            strings(&["#<1,2>Model", "#<2,1>Small", "#<2,1>Large"]),
            strings(&["#F1", "#EM", "#F1", "#EM"]),
            strings(&["Toy A", "61.0", "52.3", "70.1", "*60.2*"]),
            strings(&["Toy B", "*63.5*", "54.0", "71.9", "59.8"]),
            strings(&["<5,1>_Ablations_"]),
            strings(&["Toy A & B", "60", "51", "69", "58"]),
        ]
    );
    assert_eq!(tables[1]["label"], "Table 2");
    assert_eq!(
        rows(tables[1]),
        [
            strings(&["#Key", "#Value^1"]),
            strings(&["one", "first line\nsecond line"]),
        ]
    );
    assert!(doc
        .paragraphs()
        .iter()
        .any(|note| note.contains("An invented value.")));
    assert_eq!(inline(&tables[2]["caption"]), "A long table.");
    assert_eq!(
        rows(tables[2]),
        [
            strings(&["#Name", "#Count"]),
            strings(&["alpha", "1"]),
            strings(&["beta", "2"]),
        ]
    );
    assert_eq!(
        rows(tables[3]),
        [strings(&["1", "2"]), strings(&["3", "4"])]
    );
    assert!(doc
        .paragraph("A grid without")
        .starts_with("Tables~[tab-1|1] and~[tab-3|3] are invented."));
}

#[test]
fn a_spanish_article_names_its_parts_in_spanish() {
    let project = fixture("spanish-utf8");
    write(project.path(), "mapa.png", &png(2, 2));
    let doc = read(project.path(), "main.tex");
    assert_eq!(doc.json["lang"], "es");
    assert_eq!(
        doc.title(),
        "Año nuevo en la península: medición de señales"
    );
    assert_eq!(
        doc.paragraph("pingüino"),
        "El pingüino comió piñas; “así de simple” —dijo él— en la pág.~3. ¿Funciona? «Sí», aunque el corazón y el ñandú no lo sabían."
    );
    assert_eq!(doc.blocks("figure")[0]["label"], "Figura 1");
    assert_eq!(doc.blocks("table")[0]["label"], "Cuadro 1");
    assert!(doc.paragraph("Trivial").contains("Demostración"));
}

#[test]
fn a_latin1_file_is_read_beside_a_utf8_one() {
    let project = fixture("latin1");
    let text = fs::read_to_string(project.path().join("main.tex")).unwrap();
    let bytes: Vec<u8> = text
        .chars()
        .map(|ch| u8::try_from(u32::from(ch)).unwrap())
        .collect();
    assert!(std::str::from_utf8(&bytes).is_err());
    write(project.path(), "main.tex", &bytes);
    let doc = read(project.path(), "main.tex");
    assert_eq!(doc.json["lang"], "fr");
    assert_eq!(doc.title(), "Étude d’un modèle");
    assert_eq!(doc.headings(), [heading(2, "1", "Résumé")]);
    assert_eq!(
        doc.paragraph("façade"),
        "Le modèle décrit la façade où l’été s’achève, à 25° près."
    );
    assert_eq!(
        doc.paragraph("la suite"),
        "Voir~la suite, enregistrée en UTF-8 : déjà vu."
    );
}

#[test]
fn a_paper_in_several_files_is_read_in_order_and_stays_inside_its_folder() {
    let outside = folder(&[("secret.tex", "The secret text.")]);
    let project = outside.path().join("papers/split");
    copy(&fixture_path("multi-file"), &project);
    let image = png(6, 1);
    write(&project, "images/flow.png", &image);
    #[cfg(unix)]
    std::os::unix::fs::symlink(
        outside.path().join("secret.tex"),
        project.join("linked.tex"),
    )
    .unwrap();
    let doc = read(&project, "paper.tex");

    assert_eq!(doc.title(), "Split Project");
    assert_eq!(
        doc.headings(),
        [
            heading(2, "1", "Introduction"),
            heading(2, "2", "Method"),
            heading(2, "3", "Results"),
        ]
    );
    assert_eq!(
        doc.paragraph("builds on"),
        "The Project builds on earlier work~[[ref-knuth84|1], [ref-lamport94|2]]."
    );
    assert_eq!(
        doc.paragraph("extends"),
        "The cost $C_{\\mathrm{tot}}$ extends Section~[sec-1|1]."
    );
    let results = doc.paragraph("agree");
    assert!(
        results.starts_with("Figure~[fig-1|1] and [[ref-lamport94|2], Chapter~2] agree."),
        "{results}"
    );
    assert!(doc
        .paragraphs()
        .iter()
        .any(|text| text.contains("The answer is 42.")));
    assert_eq!(doc.assets[0].name, format!("{}.png", digest(&image)));
    let whole = doc.json.to_string();
    assert!(!whole.contains("secret text"));
    assert!(!whole.contains("follows the end"));
    assert!(!whole.contains("root:"));
    let lamport = doc.reference("ref-lamport94");
    assert_eq!(
        lamport["text"],
        "Leslie Lamport. LaTeX: a document preparation system. Addison-Wesley, 1994."
    );
}

#[test]
fn a_bibliography_database_lists_the_cited_works() {
    let doc = read(fixture("bib-only").path(), "main.tex");
    let references = doc.json["references"].as_array().unwrap();
    // The plain style sorts by author, so Alpha is 1; the uncited book is left out.
    assert_eq!(references.len(), 2);
    let alpha = doc.reference("ref-alpha2019");
    assert_eq!(alpha["label"], "1");
    assert_eq!(alpha["title"], "Placeholder graphs");
    assert_eq!(alpha["arxiv"], "1901.00001");
    assert_eq!(
        alpha["authors"],
        serde_json::json!(["Ana Alpha", "Berta Beta", "Carla Gamma"])
    );
    let zeta = doc.reference("ref-zeta2020");
    assert_eq!(zeta["label"], "2");
    assert_eq!(zeta["title"], "On Zeta functions of toy graphs");
    assert_eq!(zeta["doi"], "10.1000/synthetic.12.3");
    assert_eq!(zeta["year"], "2020");
    assert_eq!(
        zeta["authors"],
        serde_json::json!(["Zoë Zeta", "Bob van der Alpha"])
    );
    let text = zeta["text"].as_str().unwrap();
    assert!(
        text.contains("Zoë Zeta") && text.contains("Journal of Examples") && text.contains("2020"),
        "{text}"
    );
    assert_eq!(
        doc.paragraph("First"),
        "First [[ref-zeta2020|2]], then [[ref-alpha2019|1], [ref-zeta2020|2]], and nothing for [?]."
    );
}

/// Records what it is asked to draw.
struct Recorder {
    seen: std::cell::RefCell<Vec<(String, String)>>,
    pdf: Option<PathBuf>,
}

impl Drawings for Recorder {
    fn render(&self, drawing: &Drawing, _: &dyn Fn() -> bool) -> Option<PathBuf> {
        self.seen
            .borrow_mut()
            .push((drawing.preamble.clone(), drawing.body.clone()));
        self.pdf.clone()
    }
    fn convert(&self, file: &Path, _: &dyn Fn() -> bool) -> Option<PathBuf> {
        let name = file.file_name()?.to_str()?.to_owned();
        self.seen.borrow_mut().push((name, String::new()));
        self.pdf.clone()
    }
}

/// The preamble of the last drawing in a paper.
fn drawing_preamble(preamble: &str) -> String {
    let recorder = Recorder {
        seen: Default::default(),
        pdf: None,
    };
    let source = format!(
        "\\documentclass{{article}}{preamble}\\begin{{document}}\\begin{{tikzpicture}}\\end{{tikzpicture}}\\end{{document}}"
    );
    let project = folder(&[("main.tex", &source)]);
    let converted = convert(project.path(), "main.tex", &recorder, &never);
    assert!(converted.is_ok());
    let seen = recorder.seen.into_inner();
    seen.into_iter().last().unwrap().0
}

#[test]
fn a_drawing_loads_what_the_class_may_and_the_options_the_paper_gives() {
    let preamble = drawing_preamble("");
    for name in ["amsmath", "amssymb", "graphicx", "xcolor"] {
        assert!(preamble.contains(&format!("\\usepackage{{{name}}}")));
    }
    let preamble =
        drawing_preamble("\\usepackage[leqno]{amsmath}\\usepackage[usenames,dvipsnames]{color}");
    assert_eq!(preamble.matches("{amsmath}").count(), 1);
    assert!(preamble.contains("\\usepackage[leqno]{amsmath}"));
    assert!(!preamble.contains("{xcolor}"));
}

#[test]
fn a_drawing_finds_the_folders_of_figures_and_the_lengths_the_paper_declares() {
    let preamble = drawing_preamble(
        r"\graphicspath{{figures/}{plots/}}\newlength{\wide}\newlength\wide\setlength{\wide}{3cm}\addtolength{\textheight}{1cm}\setlength{\bibsep}{2pt}\setlength{\unitlength}{1mm}\DeclarePairedDelimiter{\pair}{\langle}{\rangle}",
    );
    assert!(preamble.contains(r"\graphicspath{{figures/}{plots/}}"));
    assert_eq!(preamble.matches(r"\newlength{\wide}").count(), 1);
    assert!(preamble.contains(r"\setlength{\wide}{3cm}"));
    assert!(preamble.contains(r"\setlength{\unitlength}{1mm}"));
    assert!(!preamble.contains("textheight") && !preamble.contains("bibsep"));
    assert!(preamble.contains(r"\DeclarePairedDelimiter{\pair}{\langle}{\rangle}"));
}

#[test]
fn a_postscript_figure_is_converted_unless_its_pdf_is_there() {
    let project = folder(&[
        (
            "main.tex",
            r"\documentclass{article}\begin{document}\includegraphics{one}\includegraphics{two.eps}\includegraphics{three.EPS}\includegraphics{two}\end{document}",
        ),
        ("one.eps", "%!PS-Adobe-3.0 EPSF-3.0\n"),
        ("two.eps", "%!PS-Adobe-3.0 EPSF-3.0\n%%Title: two\n"),
        ("three.EPS", "%!PS\n"),
    ]);
    write(project.path(), "three.pdf", PDF);
    let rendered = folder(&[]);
    write(rendered.path(), "converted.pdf", PDF);
    let recorder = Recorder {
        seen: Default::default(),
        pdf: Some(rendered.path().join("converted.pdf")),
    };
    let converted = convert(project.path(), "main.tex", &recorder, &never)
        .unwrap_or_else(|failure| panic!("{}", failure.message));
    let seen = recorder.seen.into_inner();
    let names: Vec<&str> = seen.iter().map(|(name, _)| name.as_str()).collect();
    assert_eq!(names, ["one.eps", "two.eps"]);
    assert_eq!(converted.full_text["readingIssues"], serde_json::json!([]));
    let doc = read(project.path(), "main.tex");
    assert_eq!(doc.issues().len(), 3);
}

#[test]
fn a_mark_drawn_in_a_line_of_text_or_a_cell_is_not_rendered() {
    let marks = r"\begin{tabular}{c}\tikz{\draw (0,0);} A\end{tabular}";
    assert!(drawings_of(marks).is_empty());
    assert!(drawings_of(r"A \tikz{\draw (0,0);} mark.").is_empty());
    let float = |kind| format!("\\begin{{{kind}}}{marks}\\caption{{C}}\\end{{{kind}}}");
    assert!(drawings_of(&float("table")).is_empty());
    assert_eq!(drawings_of(&float("figure")).len(), 1);
}

/// The code of the drawings a text has.
fn drawings_of(tex: &str) -> Vec<String> {
    let recorder = Recorder {
        seen: Default::default(),
        pdf: None,
    };
    let source = format!("\\documentclass{{article}}\\newenvironment{{plot}}{{\\begin{{aligned}}\\begin{{tikzpicture}}}}{{\\draw (9,9);\\end{{tikzpicture}}\\end{{aligned}}}}\\begin{{document}}{tex}\\end{{document}}");
    let project = folder(&[("main.tex", &source)]);
    let converted = convert(project.path(), "main.tex", &recorder, &never);
    assert!(converted.is_ok());
    let seen = recorder.seen.into_inner();
    seen.into_iter().map(|(_, body)| body).collect()
}

#[test]
fn a_drawing_ends_with_the_environment_of_the_paper_that_began_it() {
    let two = r"\begin{plot}\draw (1,1);\end{plot} and \begin{plot}\draw (2,2);\end{plot}";
    for tex in [
        format!("{two} after"),
        format!("\\[{two}\\] after"),
        format!("\\textbf{{$${two}$$}} after"),
    ] {
        let seen = drawings_of(&tex);
        assert_eq!(seen.len(), 2, "{tex}: {seen:?}");
        for (body, own) in seen.iter().zip(["(1,1)", "(2,2)"]) {
            let body = body.replace(' ', "");
            assert_eq!(
                body,
                format!("\\begin{{tikzpicture}}\\draw{own};\\draw(9,9);\\end{{tikzpicture}}")
            );
        }
    }
    let doc = article(
        r"\newenvironment{plot}{\begin{tikzpicture}}{\end{tikzpicture}}",
        r"Before. \begin{plot}\draw (1,1);\end{plot} After. \begin{tikzpicture}\draw (2,2);\end{tikzpicture} End.",
    );
    assert_eq!(doc.paragraphs(), ["Before.", "After.", "End."]);
}

#[test]
fn text_boxes_in_a_formula_keep_their_own_formulas() {
    let doc = body(
        r"Let $C=\fbox{$a\to b$}$ and $D=\raisebox{.5\height}{$c$}\rlap{$d$}$ be. $\mathcal{E}=\llap{x}$ too.",
    );
    assert_eq!(
        doc.paragraphs(),
        [r"Let $C=\fbox{$a\to b$}$ and $D=\text{$c$}\rlap{$d$}$ be. $\mathcal{E}=\llap{x}$ too."]
    );
}

#[test]
fn a_drawing_keeps_the_styles_of_the_paper() {
    let preamble = drawing_preamble(
        "\\tikzstyle{dot}=[circle, fill=black]\\tikzstyle{every node} += [font=\\small]\\tikzcdset{arrow style=tikz}",
    );
    assert!(preamble.contains("\\tikzstyle{dot}=[circle, fill=black]"));
    assert!(preamble.contains("\\tikzstyle{every node}+=[font=\\small]"));
    assert!(preamble.contains("\\tikzcdset{arrow style=tikz}"));
}

#[test]
fn a_drawing_that_cannot_be_rendered_keeps_its_caption() {
    let doc = read(fixture("tikz").path(), "main.tex");
    let figures = doc.blocks("figure");
    assert_eq!(figures.len(), 2);
    for (figure, label, caption) in [
        (figures[0], "Figure 1", "A flow chart."),
        (figures[1], "Figure 2", "A parabola."),
    ] {
        assert_eq!(figure["images"], serde_json::json!([]));
        assert_eq!(figure["label"], label);
        assert_eq!(inline(&figure["caption"]), caption);
    }
    assert_eq!(
        doc.json["readingIssues"],
        serde_json::json!([
            { "kind": "figure", "target": figures[0]["id"], "label": "Figure 1" },
            { "kind": "figure", "target": figures[1]["id"], "label": "Figure 2" },
        ])
    );
    assert_eq!(doc.json["conversionErrors"], 0);
    assert_eq!(
        doc.paragraph("follows"),
        "Figure~[fig-2|2] follows Figure~[fig-1|1]."
    );
}

#[test]
fn a_rendered_drawing_is_an_asset_of_its_figure() {
    let project = fixture("tikz");
    let rendered = folder(&[]);
    write(rendered.path(), "drawing.pdf", PDF);
    let recorder = Recorder {
        seen: Default::default(),
        pdf: Some(rendered.path().join("drawing.pdf")),
    };
    let converted = convert(project.path(), "main.tex", &recorder, &never)
        .unwrap_or_else(|failure| panic!("{}", failure.message));
    let name = format!("{}.pdf", digest(PDF));
    let doc = Doc {
        json: converted.full_text,
        assets: converted.assets,
    };
    assert_eq!(
        doc.blocks("figure")[0]["images"][0]["src"],
        format!("papertok-asset:{name}")
    );
    // Both drawings came back as the same file.
    assert_eq!(doc.assets.len(), 1);
    assert_eq!(doc.assets[0].file, rendered.path().join("drawing.pdf"));
    assert!(doc.issues().is_empty());

    let seen = recorder.seen.borrow();
    assert_eq!(seen.len(), 2);
    let (preamble, body) = &seen[0];
    for needed in [
        "\\usepackage{tikz}",
        "\\usepackage{pgfplots}",
        "\\pgfplotsset{compat=1.18}",
        "\\usetikzlibrary{arrows.meta,positioning}",
        "\\definecolor{brand}{RGB}{10,20,30}",
        "\\tikzset{box/.style={draw, fill=brand}}",
        "\\nodename",
    ] {
        assert!(preamble.contains(needed), "{needed} in {preamble}");
    }
    assert!(!preamble.contains("documentclass"));
    assert!(body.starts_with("\\begin{tikzpicture}[node distance=2cm]"));
    assert!(body.ends_with("\\end{tikzpicture}"));
    assert!(body.contains("\\node[box] (a) {\\nodename}; % the first node\n"));
    assert!(seen[1].1.contains("\\begin{axis}[xlabel=$x$, ylabel=$y$]"));
}

#[test]
fn a_source_with_mistakes_keeps_its_text() {
    let doc = read(fixture("malformed").path(), "main.tex");
    let whole = doc.json.to_string();
    for text in [
        "First",
        "A stray closing brace",
        "Quoted without an end.",
        "Second",
        "kept text",
        "Text in an unknown environment.",
        "Lost",
    ] {
        assert!(whole.contains(text), "{text} in {whole}");
    }
    assert!(!whole.contains("This text is disabled"));
    assert!(!whole.contains("unknowncommand"));
}

/// The page's own tests read the same `expected.json`, so neither side can change a shape
/// alone.
#[test]
fn every_shape_is_the_one_the_page_reads() {
    let project = fixture("contract");
    let expected = fs::read(project.path().join("expected.json")).unwrap_or_default();
    let expected: Value = serde_json::from_slice(&expected).unwrap_or_default();
    let converted = read(project.path(), "main.tex").json;
    let written = serde_json::to_string_pretty(&converted).unwrap();
    assert!(converted == expected, "the converter now gives:\n{written}");
}

#[test]
fn the_latex_papertok_writes_reads_back_as_the_saved_article() {
    let project = fixture("papertok-generated");
    write(project.path(), "figure-1.png", &png(7, 3));
    write(project.path(), "figure-2.pdf", PDF);
    let doc = read(project.path(), "main.tex");

    assert_eq!(doc.title(), "A saved article");
    assert_eq!(
        doc.json["affiliations"],
        serde_json::json!(["Department of Examples, Sampleton"])
    );
    assert_eq!(doc.abstract_(), ["The saved abstract."]);
    let heading = doc.blocks("heading")[0];
    assert_eq!(heading["id"], "S1");
    assert_eq!(inline(&heading["children"]), "1 Introduction");

    let growth = doc.paragraph("Growth follows");
    assert!(
        growth.starts_with("Growth follows $x^{2}$ as shown by [bib.bib1|1] and by _every_ sample"),
        "{growth}"
    );
    assert!(growth.contains("in [S1.E3|(3)]."), "{growth}");
    let paragraph = doc
        .blocks("p")
        .into_iter()
        .find(|block| inline(&block["children"]).contains("Growth"))
        .unwrap();
    let highlight = paragraph["children"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["t"] == "highlight")
        .unwrap();
    assert_eq!(highlight["token"], "a".repeat(64));
    assert_eq!(highlight["color"], "teal");
    assert_eq!(inline(&highlight["children"]), "by _every_ sample");

    let equation = doc.blocks("equation")[0];
    assert_eq!(equation["id"], "S1.E3");
    assert_eq!(equation["label"], "(3)");
    assert_eq!(equation["tex"], "E=mc^{2}");

    let list = doc.blocks("list")[0];
    assert_eq!(list["itemBlocks"][1].as_array().unwrap().len(), 2);

    let table = doc.blocks("table")[0];
    assert_eq!(table["id"], "S1.T1");
    assert_eq!(table["label"], "Table 1");
    assert_eq!(inline(&table["caption"]), "Saved values.");
    assert_eq!(
        rows(table),
        [
            strings(&["#Name", "#<2,1>Values"]),
            strings(&["<1,2>Toy", "1", "2"]),
            strings(&["[34]", "4"]),
        ]
    );

    let figure = doc.blocks("figure")[0];
    assert_eq!(figure["id"], "S1.F1");
    assert_eq!(figure["label"], "Figure 1");
    assert_eq!(inline(&figure["caption"]), "Two saved panels.");
    let images = figure["images"].as_array().unwrap();
    assert_eq!(images.len(), 2);
    assert_eq!(images[0]["id"], "S1.F1.sf1");
    assert_eq!(images[0]["alt"], "A toy plot");
    assert_eq!(images[0]["label"], "(a)");
    assert_eq!(inline(&images[0]["caption"]), "The first panel.");
    assert_eq!(images[1]["mimeType"], "application/pdf");
    assert_eq!(images[1]["label"], "(b)");

    assert_eq!(doc.json["notes"][0]["id"], "fn1");
    assert_eq!(
        doc.notes()[0],
        "A saved note with a <https://example.org/note|link>."
    );
    let reference = doc.reference("bib.bib1");
    assert_eq!(reference["label"], "1");
    assert!(reference["text"]
        .as_str()
        .unwrap()
        .starts_with("A. Example, Saved work, 2020."));
    assert_eq!(reference["url"], "https://example.org/work");
    // Notes and references are lists of their own, not sections of the body.
    assert_eq!(doc.blocks("heading").len(), 1);
}

#[test]
fn an_agent_scaffold_converts() {
    let doc = body("\\title{A paper}\\author{}\\date{}\\maketitle\n\\noindent This is an unfinished reconstruction from the paper text loaded in PaperTok.\n% Replace this scaffold.");
    assert_eq!(doc.title(), "A paper");
    assert_eq!(
        doc.paragraphs(),
        ["This is an unfinished reconstruction from the paper text loaded in PaperTok."]
    );
}

#[test]
fn displays_become_one_formula_katex_reads() {
    let displays = [
        ("\\[ a = b \\]", "", "a = b"),
        ("$$ a = b $$", "", "a = b"),
        ("\\begin{equation*} a \\end{equation*}", "", "a"),
        ("\\begin{equation} a \\label{x} \\end{equation}", "(1)", "a"),
        (
            "\\begin{gather} a \\\\ b \\nonumber \\end{gather}",
            "(1)",
            "\\begin{gathered} a \\\\ b \\end{gathered}",
        ),
        (
            "\\begin{eqnarray} a &=& b \\nonumber \\\\ &<& c \\end{eqnarray}",
            "(1)",
            "\\begin{aligned} a &= b \\\\ &< c \\end{aligned}",
        ),
        ("\\begin{equation} a \\tag{A1} \\end{equation}", "(A1)", "a"),
        ("\\begin{equation} a \\notag \\end{equation}", "", "a"),
    ];
    for (source, label, tex) in displays {
        assert_eq!(
            body(source).equations(),
            [(label.to_owned(), tex.to_owned())],
            "{source}"
        );
    }
}

#[test]
fn subequations_share_their_number() {
    let doc = body("\\begin{subequations}\\label{all}\\begin{equation}a\\label{a}\\end{equation}\n\\begin{equation}b\\end{equation}\\end{subequations}\n\\begin{equation}c\\end{equation}\n\nSee \\eqref{all} and \\eqref{a}.");
    let labels: Vec<_> = doc
        .equations()
        .into_iter()
        .map(|(label, _)| label)
        .collect();
    assert_eq!(labels, ["(1a)", "(1b)", "(2)"]);
    let text = doc.paragraph("See");
    assert!(text.contains("|(1)]") && text.contains("|(1a)]"), "{text}");
}

#[test]
fn text_commands_become_marks_and_letters() {
    for (source, expected) in [
        ("{\\bf bold} and {\\em slanted}", "*bold* and _slanted_"),
        ("a~b --- c -- d", "a~b — c – d"),
        ("``quoted'' and `one'", "“quoted” and ‘one’"),
        (
            "Erd\\H{o}s, Stra\\ss e, \\O rsted, \\c{c}a",
            "Erdős, Straße, Ørsted, ça",
        ),
        ("\\verb|a_b \\x|", "`a_b \\x`"),
        ("50\\,\\% \\& \\#1 \\_x \\{y\\}", "50\u{202f}% & #1 _x {y}"),
        ("one\\\\two\\newline three", "one\ntwo\nthree"),
        (
            "\\href{https://example.org/a_b\\%20c}{site}",
            "<https://example.org/a_b%20c|site>",
        ),
        (
            "\\url{https://example.org/~x}",
            "<https://example.org/~x|https://example.org/~x>",
        ),
        ("\\href{javascript:alert(1)}{bad}", "bad"),
        ("\\unknown[opt]{kept} text", "kept text"),
        ("\\vspace{2cm}\\hspace*{1em}clean\\phantom{no}", "clean"),
        ("\\iffalse no \\else yes \\fi", "yes"),
        ("a\\textsuperscript{th} \\ensuremath{x^2}", "a^th $x^2$"),
    ] {
        assert_eq!(body(source).paragraphs(), [expected], "{source}");
    }
}

#[test]
fn an_unknown_reference_prints_question_marks() {
    let doc = body("See \\ref{none}, \\cite{nobody} and \\nocite{x}done.");
    assert_eq!(doc.paragraphs(), ["See ??, [?] and done."]);
    assert_eq!(doc.json["conversionErrors"], 0);
}

#[test]
fn a_picture_the_reader_cannot_draw_is_reported() {
    let project = folder(&[(
        "main.tex",
        "\\documentclass{article}\\begin{document}Text.\n\\begin{figure}\\includegraphics{plot.eps}\\caption{An old plot.}\\end{figure}\n\\begin{figure}\\includegraphics{absent}\\caption{Nothing.}\\end{figure}\\end{document}",
    )]);
    write(project.path(), "plot.eps", b"%!PS-Adobe-3.0 EPSF-3.0\n");
    let doc = read(project.path(), "main.tex");
    assert_eq!(doc.blocks("figure").len(), 2);
    assert!(doc.assets.is_empty());
    let labels: Vec<_> = doc.issues().iter().map(|issue| &issue["label"]).collect();
    assert_eq!(labels, ["Figure 1", "Figure 2"]);
}

#[test]
fn an_extension_does_not_decide_what_a_picture_is() {
    let project = folder(&[(
        "main.tex",
        "\\documentclass{article}\\begin{document}Text.\n\\begin{figure}\\includegraphics{a.jpg}\\includegraphics{b.png}\\caption{Two.}\\end{figure}\\end{document}",
    )]);
    let image = png(2, 2);
    write(project.path(), "a.jpg", &image);
    write(project.path(), "b.png", &image);
    let doc = read(project.path(), "main.tex");
    assert_eq!(doc.assets.len(), 1);
    assert_eq!(doc.assets[0].name, format!("{}.png", digest(&image)));
}

#[test]
fn a_source_without_text_asks_for_another_root() {
    let project = folder(&[(
        "main.tex",
        "\\documentclass{article}\\begin{document}\\end{document}",
    )]);
    let failure = convert(project.path(), "main.tex", &NoDrawings, &never)
        .err()
        .unwrap();
    assert!(failure.template);
    let outside = convert(project.path(), "../main.tex", &NoDrawings, &never)
        .err()
        .unwrap();
    assert!(!outside.template);
}

#[test]
fn a_cancelled_conversion_stops() {
    let project = fixture("neurips");
    let calls = Cell::new(0);
    let stop = || {
        calls.set(calls.get() + 1);
        true
    };
    let failure = convert(project.path(), "main.tex", &NoDrawings, &stop)
        .err()
        .unwrap();
    assert_eq!(failure.message, compile::CANCELLED);
    assert!(!failure.template);
    assert!(calls.get() > 0);
}

#[test]
fn a_table_set_in_a_tex_box_is_a_table() {
    let doc = body(
        r"Text.
\begin{table}
\caption{Fits.}
\newdimen\digitwidth \setbox0=\hbox{\rm 0} \digitwidth=\wd0
\setbox1=\vbox to 5cm{\catcode`*=\active \def*{\kern\digitwidth}
\halign{\hbox to 1in{#\leaders\hbox{.}\hfil}\tabskip 1em&\hfil$#$\hfil&$#$\cr
\noalign{\vskip 3pt\hrule}
Name&\omit Best&\omit Mean\cr
\noalign{\hrule}
Density&1.0*&x\pm1\cr
\multispan3\hfil Together\hfil\cr
}}
$$\hss\copy1\hss$$
\end{table}
",
    );
    let tables = doc.blocks("table");
    assert_eq!(tables.len(), 1);
    assert_eq!(tables[0]["label"], "Table 1");
    assert_eq!(inline(&tables[0]["caption"]), "Fits.");
    assert_eq!(
        rows(tables[0]),
        [
            strings(&["#Name", "#Best", "#Mean"]),
            strings(&["Density", "$1.0$", "$x\\pm1$"]),
            strings(&["<3,1>Together"]),
        ]
    );
    assert_eq!(doc.paragraphs(), ["Text."]);
}

#[test]
fn a_box_that_names_itself_ends() {
    let doc =
        body(r"\sbox{\x}{One \usebox{\x}}\newlength{\wide}\wide=3cm Before \usebox{\x}after.");
    assert_eq!(doc.paragraphs(), ["Before One after."]);
}

#[test]
fn a_formula_that_is_only_a_drawing_gives_it_its_number() {
    let doc = article(
        "\\usepackage{tikz-cd}",
        r"See \eqref{square}.
\begin{equation}\label{square}\begin{aligned}\begin{tikzcd}A\ar[r]&B\end{tikzcd}\end{aligned}\end{equation}
\[\xymatrix@R=1em{A\ar[r]&B}\]",
    );
    assert!(doc.equations().is_empty());
    let figures = doc.blocks("figure");
    assert_eq!(figures.len(), 2);
    assert_eq!(figures[0]["label"], "(1)");
    let target = figures[0]["id"].as_str().unwrap();
    assert_eq!(doc.paragraphs(), [format!("See [{target}|(1)].")]);
}

#[test]
fn text_beside_each_picture_names_its_panel() {
    let project = folder(&[(
        "main.tex",
        r"\documentclass{article}\begin{document}Text.
\begin{figure}
\begin{minipage}{0.5\textwidth}Scaled attention\\\includegraphics{a}\end{minipage}
\begin{minipage}{0.5\textwidth}Many heads\\\includegraphics{b}\end{minipage}
\caption{Two kinds.}
\end{figure}\end{document}",
    )]);
    write(project.path(), "a.png", &png(2, 2));
    write(project.path(), "b.png", &png(3, 3));
    let doc = read(project.path(), "main.tex");
    let figure = doc.blocks("figure")[0];
    assert_eq!(inline(&figure["caption"]), "Two kinds.");
    assert_eq!(inline(&figure["images"][0]["caption"]), "Scaled attention");
    assert_eq!(inline(&figure["images"][1]["caption"]), "Many heads");
}

#[test]
fn citations_follow_the_packages_the_paper_loads() {
    let list =
        r"\begin{thebibliography}{1}\bibitem[Lee(2001)]{lee} A. Lee, 2001.\end{thebibliography}";
    let cited = |preamble: &str, tex: &str| {
        article(preamble, &format!("{tex}\n\n{list}")).paragraphs()[0].clone()
    };
    assert_eq!(
        cited("\\usepackage{natbib}", r"By \cite{lee}."),
        "By [ref-lee|Lee (2001)]."
    );
    assert_eq!(
        cited("\\usepackage{naaclhlt2019}", r"Known \cite{lee}."),
        "Known ([ref-lee|Lee, 2001])."
    );
    assert_eq!(
        cited(
            "\\PassOptionsToPackage{numbers}{natbib}\\usepackage{neurips_2022}",
            r"Known \citep{lee}."
        ),
        "Known [[ref-lee|1]]."
    );
    assert_eq!(
        cited(
            "\\usepackage{natbib}\\defcitealias{lee}{L01}",
            r"In \citetalias{lee}."
        ),
        "In [ref-lee|L01]."
    );
}

#[test]
fn a_theorem_whose_name_counts_goes_on_counting() {
    let doc = article(
        r"\newcounter{thm}\newtheorem*{para}{\addtocounter{thm}{1}\arabic{thm}}",
        r"\begin{para}One.\end{para}\begin{para}Two.\end{para}",
    );
    assert_eq!(doc.paragraphs(), ["*1.* One.", "*2.* Two."]);
}

#[test]
fn a_counter_freed_from_its_section_runs_through_the_paper() {
    let doc = article(
        r"\usepackage{amsmath}\numberwithin{equation}{section}\counterwithout{equation}{section}",
        r"\section{A}\begin{equation}a\end{equation}\section{B}\begin{equation}b\end{equation}",
    );
    let expected = [("(1)", "a"), ("(2)", "b")];
    assert_eq!(
        doc.equations(),
        expected.map(|(label, tex)| (label.to_owned(), tex.to_owned()))
    );
}

#[test]
fn an_unclosed_group_loses_no_paragraph() {
    let doc = body("Text \\textbf{bold and on.\n\nSecond paragraph.\n\n\\section{After}\n\nThird.");
    assert!(doc.paragraph("Second")[..].contains("Second paragraph."));
    assert_eq!(doc.headings(), [heading(2, "1", "After")]);
    doc.paragraph("Third.");
}

#[test]
fn layout_commands_leave_the_start_of_the_document_intact() {
    for setup in [
        r"\restylefloat{table}",
        r"\restylefloat*{figure}",
        r"\setenumerate[1]{itemsep=1pt}",
        r"\setitemize{itemsep=1pt}",
    ] {
        assert_eq!(article(setup, "Text.").paragraphs(), ["Text."], "{setup}");
    }
}

#[test]
fn starred_list_settings_stay_out_of_the_text() {
    for setup in [
        r"\setitemize*{leftmargin=2em}",
        r"\setitemize[1]*{leftmargin=2em}",
        r"\setenumerate*{leftmargin=2em}",
        r"\setenumerate[1]*{leftmargin=2em}",
    ] {
        let doc = body(&format!("{setup}\nText."));
        assert_eq!(doc.paragraphs(), ["Text."], "{setup}");
    }
}

#[test]
fn title_notes_leave_the_abstract_in_its_own_section() {
    for note in [
        r"\cortext[cor1]{Corresponding author}",
        r"\fntext[1]{Author note}",
        r"\tnotetext[1]{Title note}",
        r"\printAffiliationsAndNotice{}",
        r"\maketitlesupplementary",
    ] {
        let doc = body(&format!(
            "{note}\n\\begin{{abstract}}Summary.\\end{{abstract}}\nText."
        ));
        assert_eq!(doc.abstract_(), ["Summary."], "{note}");
        assert_eq!(doc.paragraphs(), ["Text."], "{note}");
    }
}

#[test]
fn elsevier_note_marks_leave_contact_details_out_of_the_body() {
    for mark in [r"\cormark[1]", r"\fnmark[1,2]", r"\tnotemark[2]"] {
        let doc = body(&format!("{mark}\n\\ead{{contact@example.org}}\nText."));
        assert_eq!(doc.paragraphs(), ["Text."], "{mark}");
    }
}

#[test]
fn a_title_for_bookmarks_is_not_printed() {
    let doc =
        body(r"\section{\texorpdfstring{$\Lambda$CDM}{LCDM} fits} Text \texorpdfstring{$x$}{x}.");
    assert_eq!(doc.headings(), [heading(2, "1", "$\\Lambda$CDM fits")]);
    assert_eq!(doc.paragraphs(), ["Text $x$."]);
}

#[test]
fn growing_macros_and_deep_nesting_are_bounded() {
    // Each level doubles: 2^60 letters without a bound.
    let mut source = String::from("\\documentclass{article}\n\\def\\a{xx}\n");
    let names: Vec<String> = (0..60)
        .map(|n| format!("\\m{}", "x".repeat(n + 1)))
        .collect();
    source.push_str(&format!("\\def{}{{\\a\\a}}\n", names[0]));
    for pair in names.windows(2) {
        source.push_str(&format!("\\def{}{{{}{}}}\n", pair[1], pair[0], pair[0]));
    }
    source.push_str(&format!(
        "\\begin{{document}}{}\\end{{document}}",
        names.last().unwrap()
    ));
    let project = folder(&[("main.tex", &source)]);
    let failure = convert(project.path(), "main.tex", &NoDrawings, &never)
        .err()
        .unwrap();
    assert_eq!(failure.message, reader_document::LIMIT);

    let deep = |open: &str, close: &str, times: usize| {
        let source = format!(
            "\\documentclass{{article}}\\begin{{document}}Text. {}x{}\\end{{document}}",
            open.repeat(times),
            close.repeat(times)
        );
        let project = folder(&[("main.tex", &source)]);
        let _ = convert(project.path(), "main.tex", &NoDrawings, &never);
    };
    deep("{", "}", 100_000);
    deep("\\textbf{", "}", 50_000);
    deep("\\footnote{", "}", 20_000);
    deep("$\\frac{", "}", 50_000);
    deep("\\begin{quote}", "\\end{quote}", 20_000);
    deep("\\begin{itemize}\\item ", "\\end{itemize}", 10_000);
    deep("\\begin{tabular}{l}", "\\end{tabular}", 5_000);
    deep("\\iftrue ", "\\fi ", 50_000);
    deep("\\caption{\\parbox{1cm}{", "}}", 10_000);

    // Work grows with the source, not with its square.
    let long = |open: &str, part: &str, close: &str| {
        let source = format!(
            "\\documentclass{{article}}\\begin{{document}}Text. {open}{}{close}\\end{{document}}",
            part.repeat(100_000)
        );
        let project = folder(&[("main.tex", &source)]);
        let started = std::time::Instant::now();
        let _ = convert(project.path(), "main.tex", &NoDrawings, &never);
        assert!(started.elapsed().as_secs() < 60, "{part}");
    };
    long("\\begin{align}", "\\label{a}", "\\end{align}");
    long("\\begin{align}", "x\\intertext{y}", "\\end{align}");
    long("\\halign{#\\cr", "\\noalign{}", "a\\cr}");
    long("\\sbox0{a}", "\\usebox0", "");
    long("\\begin{tabular}{l}", "a&\\\\", "\\end{tabular}");
    long("", "\\cite{a}\\ref{b} ", "");
    long(
        "\\newenvironment{v}{\\begin{verbatim}}{\\end{verbatim}}\\begin{v}\\end{verbatim}",
        "\\begin{verbatim}a\\end{verbatim}",
        "",
    );
}

/// Why an article with this preamble and body cannot be converted.
fn refused(preamble: &str, tex: &str) -> String {
    let source =
        format!("\\documentclass{{article}}{preamble}\\begin{{document}}{tex}\\end{{document}}");
    let project = folder(&[("main.tex", &source)]);
    let failure = convert(project.path(), "main.tex", &NoDrawings, &never).err();
    failure.unwrap().message
}

#[test]
fn a_call_is_measured_before_it_is_written_out() {
    // Three levels of a thousand uses each: a thousand million tokens from 6 KB.
    let uses = "#1".repeat(1000);
    let preamble =
        format!("\\def\\qa#1{{\\qb{{{uses}}}}}\\def\\qb#1{{\\qc{{{uses}}}}}\\def\\qc#1{{{uses}}}");
    assert_eq!(refused(&preamble, "Text \\qa{x}"), reader_document::LIMIT);
    // A default value counts each time it is used, though no body holds it.
    let preamble = format!("\\newcommand\\x[1][{}]{{}}", "y".repeat(100_000));
    let calls = "\\x{}".repeat(400);
    assert_eq!(
        refused(&preamble, &format!("Text {calls}")),
        reader_document::LIMIT
    );
    assert_eq!(
        article(&preamble, "Text \\x{}and \\x[z]{}on.").paragraphs(),
        ["Text and on."]
    );
}

#[test]
fn a_test_with_many_negations_is_answered() {
    for (count, answer) in [(10_000, "yes"), (10_001, "no")] {
        let doc = body(&format!(
            "\\ifthenelse{{{}\\equal{{a}}{{a}}}}{{yes}}{{no}}",
            "\\NOT ".repeat(count)
        ));
        assert_eq!(doc.paragraphs(), [answer]);
    }
}

#[test]
fn what_is_shown_many_times_counts_each_time() {
    let long = "x".repeat(100_000);
    let theorems = "\\begin{t}a\\end{t}".repeat(400);
    assert_eq!(
        refused(&format!("\\newtheorem{{t}}{{{long}}}"), &theorems),
        reader_document::LIMIT
    );
    let list = format!(
        "\\begin{{thebibliography}}{{1}}\\bibitem[{long}]{{a}} A. Lee.\\end{{thebibliography}}"
    );
    for cites in [
        "\\cite{a} ".repeat(400),
        format!("\\cite{{{}}}", "a,".repeat(400)),
    ] {
        assert_eq!(
            refused("", &format!("{cites}{list}")),
            reader_document::LIMIT
        );
    }
    let labels: String = (0..400).map(|n| format!("\\label{{l{n}}}")).collect();
    let doc = body(&format!(
        "\\begin{{equation}}a\\tag{{{long}}}\\label{{first}}\\end{{equation}}{labels}See."
    ));
    assert_eq!(doc.paragraphs(), ["See."]);
}

#[test]
fn a_row_spans_no_more_columns_than_a_cell_may() {
    let wide = "\\multicolumn{1000}{c}{x}";
    let doc = body(&format!(
        "\\begin{{tabular}}{{l}}a&{wide}&{wide}\\\\b&c\\end{{tabular}}"
    ));
    assert_eq!(
        rows(doc.blocks("table")[0]),
        [strings(&["a", "<999,1>x", "x"]), strings(&["b", "c"])]
    );
}

/// Draws nothing, and puts a picture where a paper looked for one.
struct Late<'a>(&'a Path);

impl Drawings for Late<'_> {
    fn render(&self, _: &Drawing, _: &dyn Fn() -> bool) -> Option<PathBuf> {
        write(self.0, "plots/gone.png", &png(1, 1));
        None
    }
    fn convert(&self, _: &Path, _: &dyn Fn() -> bool) -> Option<PathBuf> {
        None
    }
}

#[test]
fn a_missing_picture_is_looked_for_once() {
    let picture = "\\begin{figure}\\includegraphics{gone}\\caption{A}\\end{figure}";
    let drawing = "\\begin{tikzpicture}\\end{tikzpicture}";
    let source = |between: &str| {
        format!("\\documentclass{{article}}\\graphicspath{{{{plots/}}}}\\begin{{document}}{picture}{drawing}{between}{picture}\\end{{document}}")
    };
    // The search is made again only when the folders change.
    for (between, found) in [("", 0), ("\\graphicspath{{plots/}{more/}}", 1)] {
        let project = folder(&[("main.tex", &source(between))]);
        let converted = convert(project.path(), "main.tex", &Late(project.path()), &never)
            .unwrap_or_else(|failure| panic!("{}", failure.message));
        assert_eq!(converted.assets.len(), found, "{between}");
    }
}

#[test]
fn a_counter_at_its_limit_stays_there() {
    let most = i64::MAX;
    let doc = body(&format!(
        "\\setcounter{{figure}}{{{most}}}\\begin{{figure}}\\subfloat[A]{{x}}\\caption{{C}}\\end{{figure}}\\begin{{equation}}a\\end{{equation}}"
    ));
    assert_eq!(doc.paragraph("C"), format!("*Figure {most}* C"));
    let doc = body(&format!(
        "\\setcounter{{figure}}{{-{most}}}\\addtocounter{{figure}}{{-1}}\\begin{{figure}}\\ContinuedFloat\\caption{{C}}\\end{{figure}}"
    ));
    assert_eq!(doc.paragraph("C"), format!("*Figure -{most}* C"));
}

#[test]
fn tests_that_take_their_branches_as_arguments_need_no_fi() {
    // A package's own test in the preamble does not hide the document.
    let bib = "\\renewbibmacro{in:}{\\ifentrytype{article}{}{\\printtext{x}}}";
    assert_eq!(article(bib, "Text.").paragraphs(), ["Text."]);
    // PaperTok does not know the first test, so both its texts stay.
    for (test, shown) in [
        ("\\ifmystery{One}{Two}", "OneTwo"),
        ("\\iflanguage{ngerman}{Abbildung}{Figure}", "Figure"),
        ("\\iflanguage{american}{Figure}{Abbildung}", "Figure"),
        ("\\ifundef{\\nothere}{no}{yes}", "no"),
        ("\\ifcsundef{here}{no}{yes}", "yes"),
        ("\\ifdef\\here{yes}{no}", "yes"),
        ("\\ifdefempty{\\hollow}{yes}{no}", "yes"),
        ("\\ifstrequal{a}{a}{yes}{no}", "yes"),
        ("\\ifnumequal{2}{3}{yes}{no}", "no"),
        ("\\ifnumcomp{2}{<}{3}{yes}{no}", "yes"),
        ("\\ifthispageodd{odd}{even}", "even"),
        ("\\ifdraft{draft}{final}", "final"),
        // TeX's own form goes on ending at its `\fi`.
        ("\\ifmystery One\\else Two\\fi", "Two"),
        ("\\iffalse \\ifmystery{One}{Two} a\\else b\\fi", "b"),
        ("\\iffalse \\ifmystery a\\fi b\\else c\\fi", "c"),
    ] {
        let doc = article(
            "\\newcommand\\here{x}\\newcommand\\hollow{}",
            &format!("Text {test}{{}} more."),
        );
        assert_eq!(doc.paragraphs(), [format!("Text {shown} more.")], "{test}");
        assert_eq!(doc.issues().len(), 0, "{test}");
    }
    let doc = article(
        "\\usepackage[ngerman]{babel}",
        "Text \\iflanguage{ngerman}{Abbildung}{Figure}",
    );
    assert_eq!(doc.paragraphs(), ["Text Abbildung"]);
}

#[test]
fn text_lost_after_a_conditional_without_its_end_is_reported() {
    let doc = body("Text. \\iffalse hidden \\section{Lost}");
    assert_eq!(doc.paragraphs(), ["Text."]);
    assert_eq!(doc.json["conversionErrors"], 1);
}

#[test]
fn a_definition_ends_with_its_group() {
    let labels = |tex: &str| -> Vec<String> {
        let doc = body(tex);
        let notes = doc.json["notes"].as_array().unwrap();
        let label = |note: &Value| note["label"].as_str().unwrap().to_owned();
        notes.iter().map(label).collect()
    };
    assert_eq!(
        labels("\\begingroup\\renewcommand\\thefootnote{}\\footnote{Preprint.}\\addtocounter{footnote}{-1}\\endgroup A\\footnote{B}."),
        ["", "1"]
    );
    assert_eq!(
        labels("{\\let\\thefootnote\\relax\\footnotetext{Preprint.}}A\\footnote{B}."),
        ["", "1"]
    );
    assert_eq!(
        labels("{\\renewcommand\\thefootnote{\\fnsymbol{footnote}}A\\footnote{B}} C\\footnote{D}."),
        ["∗", "2"]
    );
    // `\def` in a group, in an environment and in another group's argument.
    let shown = |tex: &str| body(tex).paragraphs().join("|");
    assert_eq!(
        shown("\\def\\a{1}{\\def\\a{2}\\a{\\def\\a{3}\\a}\\def\\a{4}\\a}\\a"),
        "2341"
    );
    assert_eq!(
        shown("\\def\\a{1}\\begin{quote}\\def\\a{2}\\a\\end{quote}\\a"),
        "2|1"
    );
    assert_eq!(
        shown("\\def\\a{1}\\textbf{\\def\\a{2}\\a}\\a \\begingroup\\let\\a\\relax\\endgroup\\a"),
        "*2*11"
    );
}

#[test]
fn a_global_definition_outlives_its_group() {
    let shown = |tex: &str| body(tex).paragraphs().join("|");
    for define in [
        "\\gdef\\a{2}",
        "\\xdef\\a{2}",
        "\\global\\def\\a{2}",
        "\\global\\long\\def\\a{2}",
        "\\long\\global\\def\\a{2}",
        "\\global\\let\\a\\b",
        "\\glet\\a\\b",
        "\\global\\expandafter\\def\\csname a\\endcsname{2}",
        // What was local before stays forgotten.
        "\\def\\a{3}{\\gdef\\a{2}}",
    ] {
        assert_eq!(
            shown(&format!("\\def\\b{{2}}\\def\\a{{1}}{{{{{define}}}\\a}}\\a")),
            "22",
            "{define}"
        );
    }
    // One in a table's cell reaches the text after the table, whatever the group holds.
    assert_eq!(
        shown("{\\def\\a{1}\\begin{tabular}{l}x{\\global\\def\\a{2}}\\end{tabular}}Text \\a"),
        "Text 2"
    );
    // The prefix is not kept for a later definition.
    assert_eq!(
        shown("\\def\\a{1}{\\global\\parskip=1pt \\def\\a{2}}\\a"),
        "1"
    );
}

#[test]
fn edef_and_xdef_expand_their_bodies_when_defined() {
    let shown = |tex: &str| body(tex).paragraphs().join("|");
    // `\edef` freezes the current value of `\sample`, while staying local to its group.
    assert_eq!(
        shown(r"\def\sample{1}\edef\frozen{\sample}\def\sample{2}\frozen-\sample"),
        "1-2"
    );
    assert_eq!(
        shown(r"\def\sample{1}\def\frozen{0}{\def\sample{2}\edef\frozen{\sample}\frozen}-\frozen"),
        "2-0"
    );
    // `\xdef` and `\global\edef` both expand at definition time and outlive their group.
    assert_eq!(
        shown(r"\def\sample{1}{\def\sample{2}\xdef\frozen{\sample}}\sample-\frozen"),
        "1-2"
    );
    assert_eq!(
        shown(r"\def\sample{1}{\def\sample{2}\global\edef\frozen{\sample}}\sample-\frozen"),
        "1-2"
    );
    // Accumulating onto the macro's own previous value works, and `\noexpand` / `\unexpanded`
    // keep the guarded command for call time.
    assert_eq!(
        shown(r"\def\acc{a}\edef\acc{\acc b}\edef\acc{\acc c}\acc"),
        "abc"
    );
    assert_eq!(
        shown(r"\def\v{1}\edef\mix{\v\noexpand\v\unexpanded{\v}}\def\v{2}\mix"),
        "122"
    );
    // Parameters and doubled `#` survive definition-time expansion alongside expanded macros.
    assert_eq!(
        shown(r"\def\tag{A}\edef\wrap#1{\tag(#1)}\def\tag{B}\wrap{x}"),
        "A(x)"
    );
    assert_eq!(
        shown(r"\def\tag{A}\edef\make{\def\inner##1{\tag-##1}}\def\tag{B}\make\inner{z}"),
        "A-z"
    );
    // `\expandafter`, `\csname` and `\unexpanded\expandafter{...}` expand as TeX expects.
    assert_eq!(
        shown(r"\def\sample{1}\edef\named{\csname sample\endcsname}\def\sample{2}\named"),
        "1"
    );
    assert_eq!(
        shown(r"\def\b{\c}\def\c{1}\edef\a{\unexpanded\expandafter{\b}}\def\b{wrong}\def\c{2}\a"),
        "2"
    );
    // Conditionals and `\newif` toggles evaluate at definition time without corrupting outer
    // conditionals, while toggle assignments (`\flagtrue`) wait until call time.
    assert_eq!(
        shown(
            r"\newif\ifflag\flagfalse\edef\setit{\flagtrue}\ifflag early\else ok\fi-\setit\ifflag late\else bad\fi"
        ),
        "ok-late"
    );
    assert_eq!(
        shown(r"\newif\ifflag\flagtrue\edef\snap{\ifflag on\else off\fi}\flagfalse\snap"),
        "on"
    );
    assert_eq!(
        shown(r"\iftrue\edef\r{\iffalse no\else yes\fi}\r\else bad\fi"),
        "yes"
    );
    // `\let` aliases to primitives (`\iffalse`, `\iftrue`, `\noexpand`, `\thesection`) expand inside `\edef`.
    assert_eq!(
        shown(r"\let\ifalias\iffalse\edef\r{\ifalias yes\else no\fi}\r{} After."),
        "no After."
    );
    assert_eq!(
        shown(r"\let\ifalias\iftrue\edef\r{\ifalias yes\else no\fi}\r{} After."),
        "yes After."
    );
    assert_eq!(
        shown(r"\def\v{1}\let\nx\noexpand\edef\a{\nx\v}\def\v{2}\a"),
        "2"
    );
    assert_eq!(
        shown(
            r"\section{A}\let\oldsec\thesection\edef\saved{\oldsec-\arabic{section}}\section{B}\saved-\thesection"
        ),
        "1-1-2"
    );
    // `\xdef` clears the global flag while expanding its body so nested local defs do not leak.
    assert_eq!(
        shown(
            r"\def\b{outer}\xdef\saved{\ifthenelse{\equal{{\def\b{inner}\b}}{inner}}{Y}{N}}\saved-\b"
        ),
        "Y-outer"
    );
    assert_eq!(
        shown(
            r"\def\b{outer}\renewcommand{\thesection}{{\def\b{inner}\b}}\section{A}\xdef\saved{\thesubsection}\saved-\b"
        ),
        "inner.0-outer"
    );
    // `\noexpand\unexpanded{...}` does not leak `\unexpanded` into math mode.
    assert_eq!(
        shown(r"\def\v{1}\edef\a{\noexpand\unexpanded{\v}}$\a$"),
        "${1}$"
    );
    // Growing an `\edef` exponentially stops cleanly at the converter's bound.
    let mut bomb = String::from(r"\def\a{xxxx}");
    for _ in 0..20 {
        bomb.push_str(r"\edef\a{\a\a}");
    }
    bomb.push_str(r"\a");
    assert_eq!(refused("", &bomb), reader_document::LIMIT);
}

#[test]
fn braces_an_unknown_command_reads_are_no_group() {
    let doc = article(
        "\\AtBeginDocument{\\newcommand\\a{x}}\\makeatletter\\@ifundefined{b}{\\newcommand\\b{y}}{}\\makeatother",
        "Text \\a\\b.",
    );
    assert_eq!(doc.paragraphs(), ["Text xy."]);
}

#[test]
fn a_drawing_forgets_the_definitions_of_a_closed_group() {
    let preamble = drawing_preamble(
        r"\def\a{1}{\def\a{2}\tikzset{every node/.style=red}\gdef\b{3}\newcommand\c{4}}\def\d{5}",
    );
    let own: Vec<&str> = preamble
        .lines()
        .filter(|line| line.starts_with("\\def") || line.starts_with("\\tikzset"))
        .collect();
    assert_eq!(
        own,
        [
            r"\def\a{1}",
            r"\tikzset{every node/.style=red}",
            r"\def\b{3}",
            r"\def\d{5}"
        ]
    );
}

#[test]
fn a_rotated_deluxetable_keeps_its_caption() {
    let doc = body(
        "\\begin{deluxetable}{ll}\\rotate\\tablecaption{Masses}\\tablehead{\\colhead{A}&\\colhead{B}}\\startdata 1&2\\enddata\\end{deluxetable}",
    );
    assert_eq!(inline(&doc.blocks("table")[0]["caption"]), "Masses");
}

#[test]
fn a_reference_names_only_what_the_document_holds() {
    let note = "\\footnote{Note \\begin{equation}a\\label{e}\\end{equation}}";
    // The section that holds the footnote is the nearest thing there is to show.
    for (tex, shown) in [
        (
            format!("Text{note} \\eqref{{e}}."),
            "Text[fn-1|^1] (1).",
        ),
        (
            format!("\\section{{One}} Text{note} \\eqref{{e}}."),
            "Text[fn-1|^1] [sec-1|(1)].",
        ),
        (
            "\\section{} \\label{s} Text \\ref{s}.".to_owned(),
            "Text 1.",
        ),
        (
            "\\begin{keywords}\\begin{equation}a\\label{e}\\end{equation}\\end{keywords} Text \\ref{e}."
                .to_owned(),
            "Text 1.",
        ),
        // A mark whose text the paper never gives.
        ("Text\\footnotemark.".to_owned(), "Text^1."),
        (
            "\\begin{itemize}\\item \\begin{equation}a\\label{e}\\end{equation}\\end{itemize} Text \\ref{e}."
                .to_owned(),
            "Text [eq-1|1].",
        ),
    ] {
        assert_eq!(body(&tex).paragraph("Text"), shown, "{tex}");
    }
}

#[test]
fn a_dollar_that_never_closes_loses_nothing() {
    let after = "today \\cite{a} and\\footnote{A note.} \\includegraphics{f}.\n\n\\begin{thebibliography}{1}\\bibitem{a} A. Lee, Title, 2020.\\end{thebibliography}";
    for (open, shown) in [("$", "$"), ("\\(", "")] {
        let source = format!(
            "\\documentclass{{article}}\\begin{{document}}Costs 5{open} {after}\\end{{document}}"
        );
        let project = folder(&[("main.tex", &source)]);
        write(project.path(), "f.png", &png(4, 4));
        let doc = read(project.path(), "main.tex");
        let cited = &doc.json["references"][0]["id"].as_str().unwrap().to_owned();
        let expected = format!("Costs 5{shown} today [[{cited}|1]] and[fn-1|^1]");
        assert_eq!(doc.paragraph("Costs"), expected);
        assert_eq!(doc.notes(), ["A note."]);
        assert_eq!(doc.blocks("figure").len(), 1);
    }
}

#[test]
fn a_database_named_many_times_is_read_once() {
    // Each reading counts against the conversion's budget, which 64 readings of 1 MB exceed.
    let entry = "@article{a, author={Lee, Ann}, title={Title}, year=2020}";
    let database = format!("{entry}\n% {}\n", "x".repeat(1024 * 1024));
    let names = "\\def\\names{refs,refs,refs,refs,refs,refs,refs,refs}";
    let listed = "\\names".repeat(8);
    let project = folder(&[
        (
            "main.tex",
            &format!(
                "\\documentclass{{article}}{names}\\begin{{document}}Text \\cite{{a}}.\\bibliography{{{listed}refs}}\\end{{document}}"
            ),
        ),
        ("refs.bib", &database),
    ]);
    let doc = read(project.path(), "main.tex");
    doc.paragraph("Text");
    assert_eq!(doc.json["conversionErrors"], 0);
    assert_eq!(doc.json["references"].as_array().unwrap().len(), 1);
}

#[test]
fn a_file_too_large_to_read_costs_only_itself() {
    let preamble = "\\documentclass{article}\\begin{document}";
    let large = "x".repeat(TEXT_LIMIT + 1);
    // A database, a listing and a bibliography are left out and reported.
    let compiled = folder(&[
        (
            "main.tex",
            &format!("{preamble}Text \\cite{{a}}.\\bibliography{{small}}\\end{{document}}"),
        ),
        ("main.bbl", &large),
        (
            "small.bib",
            "@article{a, author={Lee, Ann}, title={Title}, year=2020}",
        ),
    ]);
    let project = folder(&[
        (
            "main.tex",
            &format!("{preamble}Text \\cite{{a}}.\\bibliography{{library}}\\end{{document}}"),
        ),
        ("library.bib", &large),
        (
            "listing.tex",
            &format!("{preamble}Text.\\lstinputlisting{{library.bib}}\\end{{document}}"),
        ),
        // The text itself is never cut.
        (
            "text.tex",
            &format!("{preamble}Text.\\input{{long}}\\end{{document}}"),
        ),
        ("long.tex", &large),
    ]);
    for (doc, references) in [
        (read(project.path(), "main.tex"), 0),
        (read(project.path(), "listing.tex"), 0),
        (read(compiled.path(), "main.tex"), 1),
    ] {
        doc.paragraph("Text");
        assert_eq!(doc.json["conversionErrors"], 1);
        assert_eq!(doc.json["references"].as_array().unwrap().len(), references);
    }
    let failure = convert(project.path(), "text.tex", &NoDrawings, &never).err();
    assert_eq!(failure.unwrap().message, reader_document::LIMIT);
}

#[test]
fn a_file_read_again_counts_once() {
    let source = format!(
        "\\documentclass{{article}}\\begin{{document}}{}\\end{{document}}",
        "\\input{part}\\lstinputlisting{part.tex} ".repeat(5)
    );
    let project = folder(&[
        ("main.tex", &source),
        (
            "part.tex",
            &format!("Text.%{}\n", "x".repeat(TEXT_LIMIT / 4)),
        ),
    ]);
    let doc = read(project.path(), "main.tex");
    assert_eq!(doc.json["conversionErrors"], 0);
    let shown = doc.paragraphs();
    assert_eq!(shown.len(), 10);
    assert_eq!(shown[8], "Text.");
}

#[test]
fn code_in_an_environment_the_paper_defines_is_verbatim() {
    let preamble = "\\lstnewenvironment{code}[1][]{\\lstset{#1}}{}\\lstnewenvironment{named}[2]{}{}\\newminted{python}{linenos}\\newminted[shell]{bash}{}\\DefineVerbatimEnvironment{raw}{Verbatim}{fontsize=\\small}\\newtcblisting{boxed}[1]{title=#1}";
    for (open, name) in [
        ("{code}", "code"),
        ("{code}[language=C]", "code"),
        ("{named}{One}{{T}wo}", "named"),
        ("{pythoncode}", "pythoncode"),
        ("{pythoncode*}{linenos}", "pythoncode*"),
        ("{shell}", "shell"),
        ("{raw}", "raw"),
        ("{boxed}{A title}", "boxed"),
        ("{tcblisting}{colback=red}", "tcblisting"),
    ] {
        let doc = article(
            preamble,
            &format!("\\begin{open}\nx_1 = $a & 50% \\foo{{b}}\n\\end{{{name}}} After."),
        );
        assert_eq!(
            doc.paragraphs(),
            ["`x_1 = $a & 50% \\foo{b}`", "After."],
            "{open}"
        );
    }
}

/// Xorshift, so every run mutates the same way.
struct Random(u64);

impl Random {
    fn below(&mut self, bound: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % bound.max(1) as u64) as usize
    }
}

const FIXTURES: [(&str, &str); 13] = [
    ("aastex", "main.tex"),
    ("amsart-macros", "main.tex"),
    ("bib-only", "main.tex"),
    ("icml", "main.tex"),
    ("latin1", "main.tex"),
    ("malformed", "main.tex"),
    ("multi-file", "paper.tex"),
    ("neurips", "main.tex"),
    ("papertok-generated", "main.tex"),
    ("revtex", "main.tex"),
    ("spanish-utf8", "main.tex"),
    ("tables", "main.tex"),
    ("tikz", "main.tex"),
];

#[test]
fn cut_and_mutated_sources_always_return() {
    const PIECES: [&[u8]; 16] = [
        b"{",
        b"}",
        b"$",
        b"$$",
        b"\\",
        b"%",
        b"&",
        b"#1",
        b"\\end{",
        b"\\begin{",
        b"[",
        b"]",
        b"\\fi",
        b"\\def\\x",
        b"\xff",
        b"\\\\",
    ];
    let mut random = Random(0x9e37_79b9_7f4a_7c15);
    for (name, document) in FIXTURES {
        let project = fixture(name);
        let whole = fs::read(project.path().join(document)).unwrap();
        for round in 0..60 {
            let mut bytes = whole.clone();
            if round % 2 == 0 {
                bytes.truncate(random.below(whole.len()));
            }
            for _ in 0..round % 5 {
                let at = random.below(bytes.len());
                match random.below(3) {
                    0 => {
                        let piece = PIECES[random.below(PIECES.len())];
                        bytes.splice(at..at, piece.iter().copied());
                    }
                    1 => {
                        let end = (at + random.below(40)).min(bytes.len());
                        bytes.drain(at..end);
                    }
                    _ => {
                        if let Some(byte) = bytes.get_mut(at) {
                            *byte = random.below(256) as u8;
                        }
                    }
                }
            }
            write(project.path(), document, &bytes);
            // Returning is the assertion: no panic, no endless loop.
            let _ = convert(project.path(), document, &NoDrawings, &never);
        }
    }
}
