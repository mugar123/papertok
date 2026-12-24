//! Pair the saved and proposed source before the Reader locates passages in published text.
use super::*;
use crate::agent::translation_units::{
    reader_inputs, reader_scan as scan, Include, ReaderNames, Scan,
};
use std::collections::{BTreeMap, BTreeSet, HashSet};

#[derive(Serialize)]
pub(crate) struct VersionUnits {
    units: Vec<VersionUnit>,
    complete: bool,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Prose,
    Frozen,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VersionUnit {
    path: String,
    kind: Kind,
    old_text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    new_text: Option<String>,
}

impl VersionUnit {
    fn new(path: &str, kind: Kind, old: &str, new: &str) -> Self {
        Self {
            path: path.into(),
            kind,
            old_text: old.into(),
            new_text: (old != new).then(|| new.into()),
        }
    }

    fn proposed(&self) -> &str {
        self.new_text.as_deref().unwrap_or(&self.old_text)
    }
}

type Segment<'a> = (Kind, &'a str);

fn segments<'a>(content: &'a str, scanned: &Scan) -> Vec<Segment<'a>> {
    let mut result = Vec::new();
    let mut at = 0;
    for unit in &scanned.units {
        if at < unit.start {
            result.push((Kind::Frozen, &content[at..unit.start]));
        }
        result.push((Kind::Prose, &content[unit.start..unit.end]));
        at = unit.end;
    }
    if at < content.len() {
        result.push((Kind::Frozen, &content[at..]));
    }
    result
}

/// Charge the minimum JSON size before copying any path or text. Escapes and
/// the envelope are counted by the final serialized-size check.
struct Budget(Option<usize>);

impl Budget {
    const MIN_UNIT: usize = r#"{"path":"","kind":"prose","oldText":""}"#.len();

    fn unit(&mut self, path: &str, kind: Kind, old: &str, new: &str) -> Option<VersionUnit> {
        let minimum = Self::MIN_UNIT
            + path.len()
            + old.len()
            + if new == old {
                0
            } else {
                r#","newText":"""#.len() + new.len()
            };
        self.0 = self.0?.checked_sub(minimum);
        self.0?;
        Some(VersionUnit::new(path, kind, old, new))
    }
}

fn run(
    path: &str,
    old: &[Segment],
    new: &[Segment],
    units: &mut Vec<VersionUnit>,
    budget: &mut Budget,
) -> Option<()> {
    if old.iter().map(|s| s.0).eq(new.iter().map(|s| s.0)) {
        for (&(kind, before), &(_, after)) in old.iter().zip(new) {
            units.push(budget.unit(path, kind, before, after)?);
        }
    } else {
        let join = |parts: &[Segment]| parts.iter().map(|s| s.1).collect::<String>();
        units.push(budget.unit(path, Kind::Prose, &join(old), &join(new))?);
    }
    Some(())
}

const MAX_CELLS: usize = 16 * 1024 * 1024;

/// A longest common subsequence keeps equal anchors in order even when paragraphs move.
/// Bound the table to 32 MiB. A file too large to align still has its exact edits.
fn pair(
    path: &str,
    old: &[Segment],
    new: &[Segment],
    budget: &mut Budget,
) -> Option<Vec<VersionUnit>> {
    // For translations, all possible anchors usually already line up.
    if old.iter().map(|s| s.0).eq(new.iter().map(|s| s.0)) {
        let available: HashSet<_> = new.iter().copied().collect();
        if old
            .iter()
            .zip(new)
            .all(|(a, b)| a == b || !available.contains(a))
        {
            let mut units = Vec::new();
            run(path, old, new, &mut units, budget)?;
            return Some(units);
        }
    }
    let width = new.len() + 1;
    let cells = (old.len() + 1).checked_mul(width)?;
    if cells > MAX_CELLS {
        return None;
    }
    let mut lengths = vec![0u16; cells];
    for (i, before) in old.iter().enumerate().rev() {
        for (j, after) in new.iter().enumerate().rev() {
            let at = i * width + j;
            lengths[at] = if before == after {
                1 + lengths[at + width + 1]
            } else {
                lengths[at + width].max(lengths[at + 1])
            };
        }
    }
    let mut units = Vec::new();
    let (mut i, mut j) = (0, 0);
    let (mut left, mut right) = (0, 0);
    while i < old.len() && j < new.len() {
        let at = i * width + j;
        if old[i] == new[j] {
            run(path, &old[left..i], &new[right..j], &mut units, budget)?;
            let (kind, text) = old[i];
            units.push(budget.unit(path, kind, text, text)?);
            i += 1;
            j += 1;
            (left, right) = (i, j);
        } else if lengths[at + width] >= lengths[at + 1] {
            i += 1;
        } else {
            j += 1;
        }
    }
    run(path, &old[left..], &new[right..], &mut units, budget)?;
    Some(units)
}

fn fallback(
    path: &str,
    old: &str,
    ranges: &[(usize, usize, &str)],
    budget: &mut Budget,
) -> Option<Vec<VersionUnit>> {
    let mut units = Vec::new();
    let mut at = 0;
    for &(start, end, text) in ranges {
        if at < start {
            let gap = &old[at..start];
            units.push(budget.unit(path, Kind::Frozen, gap, gap)?);
        }
        units.push(budget.unit(path, Kind::Prose, &old[start..end], text)?);
        at = end;
    }
    if at < old.len() {
        units.push(budget.unit(path, Kind::Frozen, &old[at..], &old[at..])?);
    }
    Some(units)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Side {
    Both,
    Old,
    New,
}

enum Step {
    Unit(VersionUnit),
    Input {
        path: String,
        subfile_dir: bool,
        filtered: bool,
        preamble: bool,
        side: Side,
    },
}

fn input(include: Include, preamble: bool, side: Side) -> Step {
    let path = include.path;
    Step::Input {
        path: path.into(),
        subfile_dir: include.subfile && path.contains('/'),
        filtered: include.filtered,
        preamble,
        side,
    }
}

/// Adjacent inputs may share one frozen segment. A pure addition or deletion keeps
/// the order of every common input. A reorder has no single reading order.
fn includes_all(longer: &[Include], shorter: &[Include]) -> bool {
    let mut remaining = longer.iter();
    shorter
        .iter()
        .all(|item| remaining.any(|next| next == item))
}

/// The scanner borrows the literal paths, so their addresses locate them within a segment.
fn steps(
    old: &str,
    before: &Scan,
    new: &str,
    after: Option<&Scan>,
    units: Vec<VersionUnit>,
    inherited: Side,
    complete: &mut bool,
) -> Vec<Step> {
    let mut result = Vec::new();
    let mut left = before.includes.iter().peekable();
    let mut right = after.into_iter().flat_map(|scan| &scan.includes).peekable();
    let mut old_end = old.as_ptr() as usize;
    let mut new_end = new.as_ptr() as usize;
    for unit in units {
        old_end += unit.old_text.len();
        new_end += unit.proposed().len();
        let mut inputs = Vec::new();
        while let Some(i) = left.next_if(|i| (i.path.as_ptr() as usize) < old_end) {
            inputs.push(*i);
        }
        let mut common = HashSet::new();
        let mut side = inherited;
        if after.is_some() {
            let mut current = Vec::new();
            while let Some(i) = right.next_if(|i| (i.path.as_ptr() as usize) < new_end) {
                current.push(*i);
            }
            if includes_all(&current, &inputs) {
                common.extend(inputs);
                inputs = current;
                side = Side::New;
            } else if includes_all(&inputs, &current) {
                common.extend(current);
                side = Side::Old;
            } else {
                *complete = false;
            }
        }
        if !inputs.is_empty()
            && (unit.kind == Kind::Prose || (after.is_none() && unit.new_text.is_some()))
        {
            *complete = false;
        }
        result.push(Step::Unit(unit));
        result.extend(inputs.into_iter().map(|include| {
            input(
                include,
                false,
                if common.contains(&include) {
                    Side::Both
                } else {
                    side
                },
            )
        }));
    }
    result
}

/// Both publication and recovery must be able to replay the paired segments verbatim.
fn paired<'a>(
    path: &str,
    old: &str,
    new: &str,
    before: &mut Scan<'a>,
    after: &mut Scan<'a>,
    budget: &mut Budget,
) -> Option<Vec<VersionUnit>> {
    // With no room for an LCS table, only one-to-one pairing can succeed.
    // Avoid building segment arrays and a hash set for an oversized translation.
    let count = before.units.len();
    if count != after.units.len() && (count + 1).saturating_mul(after.units.len() + 1) > MAX_CELLS {
        return None;
    }
    if count == after.units.len()
        && count * count > MAX_CELLS
        && count * (path.len() + Budget::MIN_UNIT) + old.len() > budget.0?
    {
        budget.0 = None;
        return None;
    }
    let left = segments(old, before);
    let right = segments(new, after);
    // Each front-matter argument has its own frozen prefix. Repeated prose must
    // not let the body alignment move a title into an abstract or vice versa.
    let prefix = |scan: &Scan| {
        let end = scan.preamble_end.unwrap_or(0);
        2 * scan.units.partition_point(|unit| unit.end <= end)
    };
    let n = prefix(before);
    let units = if n > 0 && n == prefix(after) {
        let mut units = Vec::new();
        run(path, &left[..n], &right[..n], &mut units, budget)?;
        units.extend(pair(path, &left[n..], &right[n..], budget)?);
        units
    } else {
        pair(path, &left, &right, budget)?
    };
    for (scanned, proposed) in [(before, false), (after, true)] {
        let mut ranges = scanned.conditional.iter().peekable();
        let mut changes = Vec::new();
        let mut at = 0;
        for unit in &units {
            let text = if proposed {
                unit.proposed()
            } else {
                &unit.old_text
            };
            while ranges.next_if(|range| range.end <= at).is_some() {}
            if unit.new_text.is_some()
                && ranges
                    .peek()
                    .is_some_and(|range| range.start < at + text.len())
            {
                return None;
            }
            if unit.new_text.is_some() {
                changes.push(at..at + text.len());
            }
            at += text.len();
        }
        scanned.mark_changes(&changes);
    }
    let saved = units
        .iter()
        .map(|u| u.old_text.as_str())
        .collect::<String>();
    let proposed = units.iter().map(VersionUnit::proposed).collect::<String>();
    (saved == old && proposed == new).then_some(units)
}

fn same_preamble(old: &str, new: &str, before: &Scan, after: &Scan, generated: bool) -> bool {
    let same = |a: &str, b: &str| a == b || (generated && reader_annotations::added_input(a, b));
    if same(old, new) {
        return true;
    }
    if before.preamble_prose.len() != after.preamble_prose.len() {
        return false;
    }
    let (mut left, mut right) = (0, 0);
    for (a, b) in before.preamble_prose.iter().zip(&after.preamble_prose) {
        if old[left..a.start] != new[right..b.start] {
            return false;
        }
        let (was, now) = (&old[a.clone()], &new[b.clone()]);
        if was != now
            && (preamble_macros::contains_definition(was)
                || preamble_macros::contains_definition(now))
        {
            return false;
        }
        (left, right) = (a.end, b.end);
    }
    same(&old[left..], &new[right..])
}

fn plan(
    path: &str,
    (old, new): (&str, &str),
    edits: Option<&[(usize, usize, &str)]>,
    root_file: bool,
    generated: bool,
    names: &mut ReaderNames,
    budget: &mut Budget,
) -> Option<(Vec<Step>, bool)> {
    budget.0?;
    let mut before = scan(old);
    let mut after = scan(new);
    let units = before
        .as_mut()
        .and_then(|before| paired(path, old, new, before, after.as_mut()?, budget));
    for scanned in before.iter_mut().chain(after.iter_mut()) {
        names.merge(std::mem::take(&mut scanned.names));
    }
    let mut complete = units.is_some();
    if let (Some(before), Some(after)) = (&before, &after) {
        if edits.is_some() {
            complete &= before.includes.len() == after.includes.len();
        }
        if root_file || before.preamble_end.is_some() || after.preamble_end.is_some() {
            let left = before.preamble_end.map(|end| &old[..end]);
            let right = after.preamble_end.map(|end| &new[..end]);
            complete &= left.zip(right).is_some_and(|(a, b)| {
                a == b || (root_file && same_preamble(a, b, before, after, generated))
            });
            complete &= before
                .body_end
                .zip(after.body_end)
                .is_some_and(|(a, b)| old[a..] == new[b..]);
        }
    }
    let units = match (units, edits) {
        (Some(units), _) => units,
        (None, Some(ranges)) => fallback(path, old, ranges, budget)?,
        (None, None) => vec![budget.unit(path, Kind::Prose, old, new)?],
    };
    let mut ordered = Vec::new();
    if let Some(scan) = &before {
        complete &= !scan.unresolved_preamble;
        ordered.extend(
            scan.preamble_inputs
                .iter()
                .map(|i| input(*i, true, Side::Both)),
        );
    }
    ordered.extend(match before {
        Some(before) => steps(
            old,
            &before,
            new,
            after.as_ref().filter(|_| edits.is_none()),
            units,
            Side::Both,
            &mut complete,
        ),
        None => units.into_iter().map(Step::Unit).collect(),
    });
    Some((ordered, complete))
}

fn preamble_dependencies(
    root: &Path,
    document: &str,
    plans: &BTreeMap<String, Vec<Step>>,
) -> Option<(preamble_macros::Dependencies, Option<String>)> {
    let file = files::read(root, document).ok()?;
    let scanned = scan(&file.content)?;
    let end = scanned.preamble_end?;
    let dependencies = preamble_macros::dependencies(root, document, &file.content[..end])?;
    for dependency in &dependencies.literal {
        let path = platform::slashed(dependency.strip_prefix(root).ok()?)?;
        if plans.contains_key(&files::identity(root, &path)?) {
            return None;
        }
    }
    Some((dependencies, scanned.include_only.map(str::to_owned)))
}

// The native macro scan already checked every byte before the root's document opener.
// Only that exact preamble can carry private definitions into a proposed version.
fn verified_preamble_end(source: &str, root_file: bool, preamble: &str) -> usize {
    if root_file
        && source
            .strip_prefix(preamble)
            .is_some_and(|body| body.starts_with("\\begin"))
    {
        preamble.len()
    } else {
        0
    }
}

/// What the changed files gave, by path.
struct Planned {
    plans: BTreeMap<String, Vec<Step>>,
    one_sided: BTreeMap<String, Side>,
    names: ReaderNames,
    complete: bool,
}

fn ordered(
    root: &Path,
    document: String,
    planned: Planned,
    edits: &[PlannedReplacement],
    generated: Option<bool>,
    budget: &mut Budget,
) -> VersionUnits {
    let Planned {
        mut plans,
        one_sided,
        mut names,
        mut complete,
    } = planned;
    let mut units = Vec::new();
    let (mut dependencies, include_only) = preamble_dependencies(root, &document, &plans).unzip();
    let include_only = include_only.flatten();
    complete &= dependencies.is_some();
    let mut checked = dependencies
        .as_mut()
        .filter(|deps| !deps.prefixes.is_empty());
    if let Some(deps) = checked.as_deref_mut() {
        complete &= edits
            .iter()
            .all(|edit| deps.prefixes.allows_source(&edit.new_text, 0));
        // A control word can cross a replacement boundary. Check both complete file
        // texts, including frozen material and changes recovered from a checkpoint.
        for (path, steps) in &plans {
            let mut old = String::new();
            let mut new = String::new();
            for step in steps {
                if let Step::Unit(unit) = step {
                    old.push_str(&unit.old_text);
                    new.push_str(unit.proposed());
                }
            }
            for source in [&old, &new] {
                let end = verified_preamble_end(source, path == &document, &deps.root_preamble);
                complete &= deps.prefixes.allows_source(source, end);
            }
        }
    }
    complete &= !plans.keys().any(|path| crate::agent::non_prose_input(path));
    let mut seen = BTreeSet::new();
    let mut pending = vec![input(
        Include {
            path: &document,
            subfile: false,
            filtered: false,
        },
        false,
        Side::Both,
    )];
    while let Some(step) = pending.pop() {
        let (literal, subfile_dir, preamble, side) = match step {
            Step::Unit(unit) => {
                units.push(unit);
                continue;
            }
            Step::Input {
                path,
                subfile_dir,
                preamble,
                side,
                filtered,
            } => {
                if filtered
                    && include_only.as_ref().is_some_and(|list| {
                        !list.split(',').any(|entry| {
                            let entry = entry.trim();
                            entry.strip_suffix(".tex").unwrap_or(entry)
                                == path.strip_suffix(".tex").unwrap_or(&path)
                        })
                    })
                {
                    continue;
                }
                (
                    path.trim_start_matches("./").to_owned(),
                    subfile_dir,
                    preamble,
                    side,
                )
            }
        };
        if seen.len() >= FILE_LIMIT {
            complete = false;
            break;
        }
        let mut candidate = crate::agent::input_path(&literal, seen.is_empty());
        let next = loop {
            let Some(path) = files::identity(root, &candidate) else {
                complete = false;
                break Vec::new();
            };
            if let Some(steps) = plans.remove(&path) {
                complete &= one_sided.get(&path).copied().unwrap_or(Side::Both) == side;
                complete &= !preamble && seen.insert((path, preamble));
                break steps;
            }
            if seen.contains(&(path.clone(), preamble)) {
                complete = false;
                break Vec::new();
            }
            let Ok(file) = files::read_if_present(root, &path) else {
                complete = false;
                break Vec::new();
            };
            if let Some(file) = file {
                if let Some(deps) = checked.as_deref_mut() {
                    let end = if preamble && deps.literal.contains(&root.join(&path)) {
                        file.content.len()
                    } else {
                        verified_preamble_end(&file.content, path == document, &deps.root_preamble)
                    };
                    complete &= deps.prefixes.allows_source(&file.content, end);
                }
                seen.insert((path.clone(), preamble));
                if !preamble && crate::agent::non_prose_input(&path) {
                    let Some(inputs) = reader_inputs(&file.content, &mut names) else {
                        complete = false;
                        break Vec::new();
                    };
                    break inputs.iter().map(|i| input(*i, false, side)).collect();
                }
                if path == reader_annotations::SUPPORT
                    && generated.unwrap_or_else(|| {
                        reader_annotations::generated_support(root, &file.content)
                    })
                {
                    break Vec::new();
                }
                let Some(scanned) = scan(&file.content) else {
                    complete = false;
                    break Vec::new();
                };
                complete &= !scanned.unresolved_preamble;
                let mut visits: Vec<_> = scanned
                    .preamble_inputs
                    .iter()
                    .map(|i| input(*i, true, side))
                    .collect();
                if preamble {
                    visits.extend(scanned.includes.iter().map(|i| input(*i, true, side)));
                } else {
                    // The planner needs every old copy, including those outside the edit.
                    let text = &file.content;
                    if budget.0.is_none_or(|left| {
                        text.len() + scanned.units.len() * (Budget::MIN_UNIT + path.len()) > left
                    }) {
                        budget.0 = None;
                        break Vec::new();
                    }
                    let unchanged = segments(text, &scanned)
                        .into_iter()
                        .map(|(kind, part)| budget.unit(&path, kind, part, part))
                        .collect::<Option<Vec<_>>>();
                    let Some(unchanged) = unchanged else {
                        break Vec::new();
                    };
                    visits.extend(steps(
                        text,
                        &scanned,
                        text,
                        None,
                        unchanged,
                        side,
                        &mut complete,
                    ));
                    names.merge(scanned.names);
                }
                break visits;
            }
            if candidate == literal {
                // The dependency scan already checks required inputs in the root preamble.
                complete &= preamble;
                break Vec::new();
            }
            candidate.clone_from(&literal);
        };
        if budget.0.is_none() {
            return VersionUnits {
                units: Vec::new(),
                complete: false,
            };
        }
        // Like translation, we cannot resolve nested inputs relative to a subfile directory.
        let nested = subfile_dir && next.iter().any(|s| matches!(s, Step::Input { .. }));
        complete &= !nested;
        pending.extend(
            next.into_iter()
                .rev()
                .filter(|s| !nested || matches!(s, Step::Unit(_))),
        );
    }
    complete &= plans.is_empty();
    if let Some(dependencies) = dependencies {
        complete &= !seen
            .iter()
            .any(|(path, preamble)| !preamble && dependencies.may_compute(path));
        names.merge(dependencies.names);
    }
    complete &= names.safe();
    for step in pending
        .into_iter()
        .rev()
        .chain(plans.into_values().flatten())
    {
        if let Step::Unit(unit) = step {
            units.push(unit);
        }
    }
    VersionUnits { units, complete }
}

impl VersionUnits {
    fn fits(&self, answer: &impl Serialize) -> Result<bool> {
        // JSON escapes a byte at most sixfold. Allow 128 bytes for the envelope
        // (including the revision) and 64 for each unit's keys and punctuation.
        let bound = self.units.iter().fold(128usize, |total, unit| {
            let bytes = unit.path.len()
                + unit.old_text.len()
                + unit.new_text.as_ref().map_or(0, String::len);
            total + 64 + 6 * bytes
        });
        if bound <= TEXT_LIMIT {
            return Ok(true);
        }
        reader_passages::json_fits(answer, TEXT_LIMIT)
    }
}

pub(super) fn extract(
    root: &Path,
    root_file: Option<&str>,
    edits: &[PlannedReplacement],
) -> Result<Option<VersionUnits>> {
    let Some(document) = preamble_macros::chosen_root(root, root_file)? else {
        return Ok(None);
    };
    reader_publication::checked_plan(&document, edits)?;
    let document = files::identity(root, &document).unwrap_or(document);
    let mut names = ReaderNames::default();
    let mut budget = Budget(Some(TEXT_LIMIT));
    let files = reader_publication::replacements(root, edits, |file, old, ranges| {
        let path = files::identity(root, &file.path).unwrap_or_else(|| file.path.clone());
        let (steps, complete) = plan(
            &path,
            (old, &file.content),
            Some(ranges),
            path == document,
            false,
            &mut names,
            &mut budget,
        )?;
        Some((path, steps, complete))
    })
    .map_err(|e| e.message)?;
    let mut plans = BTreeMap::new();
    let mut complete = true;
    for (path, steps, paired) in files.into_iter().flatten() {
        complete &= plans.insert(path, steps).is_none();
        complete &= paired;
    }
    let mut answer = if budget.0.is_some() {
        ordered(
            root,
            document,
            Planned {
                plans,
                one_sided: BTreeMap::new(),
                names,
                complete,
            },
            edits,
            None,
            &mut budget,
        )
    } else {
        VersionUnits {
            units: Vec::new(),
            complete: false,
        }
    };
    if budget.0.is_none() || !answer.fits(&answer)? {
        answer.complete = false;
        answer.units = edits
            .iter()
            .map(|edit| VersionUnit::new(&edit.path, Kind::Prose, &edit.old_text, &edit.new_text))
            .collect();
        if !answer.fits(&answer)? {
            return Err("The proposed passages exceed the 8 MB Reader limit.".into());
        }
    }
    Ok(Some(answer))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OriginalUnits {
    #[serde(flatten)]
    version: VersionUnits,
    source_revision: String,
}

pub(super) fn original(root: &Path, root_file: Option<&str>) -> Result<Option<OriginalUnits>> {
    let Some(document) = preamble_macros::chosen_root(root, root_file)? else {
        return Ok(None);
    };
    let Some(snapshot) = history::arxiv_snapshot(root)? else {
        return Ok(None);
    };
    let staged = snapshot.source.path();
    let mut plans = BTreeMap::new();
    let mut complete = true;
    let document_path = files::identity(staged, &document).unwrap_or_else(|| document.clone());
    let mut names = ReaderNames::default();
    let mut budget = Budget(Some(TEXT_LIMIT));
    let mut bytes = 0usize;
    let generated = files::read(staged, reader_annotations::SUPPORT)
        .is_ok_and(|file| reader_annotations::generated_support(root, &file.content));
    let mut one_sided = BTreeMap::new();
    let source_revision = history::arxiv_changes(root, &snapshot, &document, |path, old, new| {
        if generated && path == reader_annotations::SUPPORT && old.is_none() {
            return Ok(());
        }
        let single = old.is_none() || new.is_none();
        if single {
            one_sided.insert(
                path.to_owned(),
                if old.is_none() { Side::New } else { Side::Old },
            );
        }
        let old = old.unwrap_or_default();
        let new = new.unwrap_or_default();
        bytes += old.len().max(new.len());
        if budget.0.is_none() || bytes > TEXT_LIMIT || old.contains(&0) || new.contains(&0) {
            complete = false;
            return Ok(());
        }
        let (Ok(old), Ok(new)) = (std::str::from_utf8(&old), std::str::from_utf8(&new)) else {
            complete = false;
            return Ok(());
        };
        let steps = if single {
            complete &= path != document_path
                && scan(if old.is_empty() { new } else { old }).is_some_and(|mut s| {
                    let whole = 0..old.len().max(new.len());
                    s.mark_changes(std::slice::from_ref(&whole));
                    names.merge(s.names);
                    s.includes.is_empty() && s.conditional.is_empty()
                });
            let Some(unit) = budget.unit(path, Kind::Prose, old, new) else {
                return Ok(());
            };
            vec![Step::Unit(unit)]
        } else {
            let Some((steps, paired)) = plan(
                path,
                (old, new),
                None,
                path == document_path,
                generated,
                &mut names,
                &mut budget,
            ) else {
                return Ok(());
            };
            complete &= paired;
            steps
        };
        plans.insert(path.into(), steps);
        Ok(())
    })?;
    files::safe_file(staged, &document)?;
    let mut version = if budget.0.is_none() || bytes > TEXT_LIMIT {
        VersionUnits {
            units: Vec::new(),
            complete: false,
        }
    } else {
        ordered(
            staged,
            document_path,
            Planned {
                plans,
                one_sided,
                names,
                complete,
            },
            &[],
            Some(generated),
            &mut budget,
        )
    };
    version.complete &= reader::source_revision(root, &document)? == source_revision;
    let mut answer = OriginalUnits {
        version,
        source_revision,
    };
    if !answer.version.fits(&answer)? {
        answer.version = VersionUnits {
            units: Vec::new(),
            complete: false,
        };
    }
    Ok(Some(answer))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn edit(root: &Path, path: &str, old: &str, new: &str) -> PlannedReplacement {
        PlannedReplacement {
            path: path.into(),
            expected_revision: files::read(root, path).unwrap().revision,
            old_text: old.into(),
            new_text: new.into(),
        }
    }

    fn document(body: &str) -> String {
        format!("\\begin{{document}}\n{body}\n\\end{{document}}")
    }

    fn replacement(old: &str, new: &str) -> VersionUnits {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        fs::write(root.join("main.tex"), document(old)).unwrap();
        let edits = [edit(root, "main.tex", old, new)];
        let answer = extract(root, Some("main.tex"), &edits).unwrap().unwrap();
        assert_eq!(
            answer
                .units
                .iter()
                .map(|u| u.old_text.as_str())
                .collect::<String>(),
            document(old)
        );
        assert_eq!(
            answer
                .units
                .iter()
                .map(VersionUnit::proposed)
                .collect::<String>(),
            document(new)
        );
        answer
    }

    fn imported(kind: &str, reason: &str, text: &str) -> source::Staging {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        fs::write(root.join("main.tex"), text).unwrap();
        fs::create_dir(root.join(".research")).unwrap();
        fs::write(root.join(".research/papertok-source"), kind).unwrap();
        history::capture(root, reason).unwrap();
        project
    }

    #[test]
    fn computed_name_at_file_start_lacks_a_statement_delimiter() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        fs::write(
            root.join("main.tex"),
            format!("\\input{{drawing}}\n{}", document("Old words.")),
        )
        .unwrap();
        fs::write(
            root.join("drawing.tex"),
            r"\expandafter\xdef\csname shelf\piece\endcsname{entry}",
        )
        .unwrap();
        assert!(
            !extract(
                root,
                Some("main.tex"),
                &[edit(root, "main.tex", "Old words.", "New words.")]
            )
            .unwrap()
            .unwrap()
            .complete
        );
    }

    #[test]
    fn computed_names_are_checked_against_the_proposed_passage() {
        let main = format!("\\input{{drawing}}\n{}", document("Old words."));
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        fs::write(root.join("main.tex"), &main).unwrap();
        fs::write(
            root.join("drawing.tex"),
            r"{\expandafter\xdef\csname shelf\piece\endcsname{entry}}",
        )
        .unwrap();
        fs::create_dir(root.join(".research")).unwrap();
        fs::write(root.join(".research/papertok-source"), "arxiv").unwrap();
        history::capture(root, history::ARXIV_ORIGINAL).unwrap();
        for (new, complete) in [
            ("New words.", true),
            (r"New \shelfone.", false),
            ("New bookshelf.", false),
            ("New ^^ text.", false),
            (r"{\csname shelf\piece\endcsname}", true),
            (
                r"{\expandafter\def\csname shelf\piece\endcsname{entry}}",
                false,
            ),
        ] {
            let answer = extract(
                root,
                Some("main.tex"),
                &[edit(root, "main.tex", "Old words.", new)],
            )
            .unwrap()
            .unwrap();
            assert_eq!(answer.complete, complete, "{new}");
            fs::write(root.join("main.tex"), main.replace("Old words.", new)).unwrap();
            let recovered = original(root, Some("main.tex")).unwrap().unwrap();
            assert_eq!(recovered.version.complete, complete, "{new}");
            fs::write(root.join("main.tex"), &main).unwrap();
        }
    }

    #[test]
    fn computed_names_in_a_verified_root_preamble_allow_body_edits() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        let source = format!(
            "{}\n{}",
            r"\def\piece{one}% a comment
\expandafter\def\csname slot\piece\endcsname{entry}",
            document("Old words.")
        );
        fs::write(root.join("main.tex"), source).unwrap();
        for (old, new, complete) in [
            ("Old words.", "New words.", true),
            ("Old words.", r"{\csname slot\piece\endcsname}", true),
            (
                "Old words.",
                r"{\expandafter\def\csname slot\piece\endcsname{entry}}",
                false,
            ),
            ("entry", "changed", false),
        ] {
            let answer = extract(root, Some("main.tex"), &[edit(root, "main.tex", old, new)])
                .unwrap()
                .unwrap();
            assert_eq!(answer.complete, complete, "{old} -> {new}");
        }
    }

    #[test]
    fn unresolved_conditionals_cannot_supply_changed_prose() {
        for (prefix, body) in [
            (
                r"\newif\ifdraft\ifdraft\keywords{Hidden words.}\fi",
                "Printed.",
            ),
            (r"\if@twocolumn\title{Hidden words.}\fi", "Printed."),
            (r"\ifdefined\test\abstract{Hidden words.}\fi", "Printed."),
            (r"\ifincsname\subtitle{Hidden words.}\fi", "Printed."),
            (
                r"\newif\ifdraft",
                "Printed.\n\n\\ifdraft\n\nHidden words.\n\n\\fi",
            ),
            ("", "\\ifdefined\\test\n\nHidden words.\n\n\\fi"),
            (
                r"\newif\ifdraft\let\Draft\ifdraft\Draft\keywords{Hidden words.}\fi",
                "Printed.",
            ),
            (
                r"\newif\ifdraft\def\Draft{\ifdraft}",
                "\\Draft\n\nHidden words.\n\n\\fi",
            ),
            ("", "\\ifdefined\\fi\\else\n\nHidden words.\n\n\\fi"),
            ("", "\\fi\n\nHidden words."),
            ("", "\\loop\n\nHidden words.\n\n\\ifnum0<2\\repeat"),
        ] {
            let main = format!("{prefix}\n{}", document(body));
            let project = imported("arxiv", history::ARXIV_ORIGINAL, &main);
            let root = project.path();
            let edits = [edit(root, "main.tex", "Hidden words.", "New words.")];
            let answer = extract(root, Some("main.tex"), &edits).unwrap().unwrap();
            fs::write(
                root.join("main.tex"),
                main.replace("Hidden words.", "New words."),
            )
            .unwrap();
            let recovery = original(root, Some("main.tex")).unwrap().unwrap();
            assert!(!answer.complete && !recovery.version.complete, "{main}");
        }
    }

    #[test]
    fn hidden_body_reads_and_computed_package_inputs_are_dependencies() {
        for (last, package, complete) in [
            (r"\newcommand{\again}{\input{part}}\again", "", false),
            (r"\begin{figure}\input{part}\end{figure}", "", false),
            (r"\begin{figure}\input{missing}\end{figure}", "", false),
            (r"\begin{table}\input{\which}\end{table}", "", false),
            (r"\ifdraft\input{other}\fi", "", false),
            (r"$\hbox{\input{part}}$", "", false),
            (r"\input{bridge.bbl}", "", false),
            ("", r"\def\which{part}\input{\which}", false),
            (
                "",
                r"\newcommand{\again}{\input{\which}}\def\which{part}",
                false,
            ),
            ("", r"\input{pa\which.tex}", false),
            ("", r"\input{other\which.tex}", true),
            (r"\input{other}", r"\input{other\which.tex}", false),
            ("", r"\input{\which.clo}", false),
            ("", r"\input\which.clo\relax", false),
            ("", r"\def\which{other}\input{\which.clo}", true),
            ("", r"\def\which{other}\input\which.clo\relax", true),
            ("", r"\input pa\which.tex\relax", false),
            (r"\begin{verbatim}\input{part}\end{verbatim}", "", true),
            (r"\begin{alltt}\input{part}\end{alltt}", "", false),
            (r"\begin{listing}\input{part}\end{listing}", "", false),
            (
                r"\begin{comment}\input{part}\end{comment}",
                r"\newenvironment{comment}{}{}",
                false,
            ),
            (r"\begin{comment}\input{part}\end{comment}", "", true),
            (r"\makeatletter\@input{part.tex}\makeatother", "", false),
            (r"\input{internal.bbl}", "", false),
            ("", r"\input{\which .tex}", false),
            ("", r"\input{\which/part}", false),
            ("", r"\input{././hel\which.tex}", false),
            ("", r"\let\Draft\ifdraft", true),
            ("", r"\def\Draft{\ifdraft}", true),
            (r"\Draft", r"\let\Draft\ifdraft", false),
            (r"\Draft", r"\def\Draft{\ifdraft}", false),
            (r"\makeatletter\@input@{part.tex}\makeatother", "", false),
            (r"\makeatletter\@input@{other.tex}\makeatother", "", true),
            ("", r"\@input@{part.tex}", false),
            ("", r"\let\again\@input@\again{part.tex}", false),
            (r"\@nameuse{input}{part}", "", false),
            (r"\@nameuse{unrelated}{part}", "", true),
            (
                r"\again",
                r"\newenvironment{comment}{}{}\def\again{\begin{comment}\@nameuse{input}{part}\end{comment}}",
                false,
            ),
            (r"\csname input\endcsname{part}", "", false),
            (r"\csname unrelated\endcsname{part}", "", true),
            (
                r"\again",
                r"\def\again{\csname include\endcsname{part}}",
                false,
            ),
            (
                r"\begin{comment}\input{part}\end{comment}",
                r"\includecomment{comment}",
                false,
            ),
            (
                r"\again",
                r"\def\which#1{part}\def\again{\input{\which X.tex}}",
                false,
            ),
        ] {
            let project = source::Staging::new(&std::env::temp_dir()).unwrap();
            let root = project.path();
            fs::create_dir(root.join(".research")).unwrap();
            fs::write(root.join(".research/papertok-source"), "arxiv").unwrap();
            let main = format!(
                "\\usepackage{{bridge}}\n{}",
                document(&format!("\\input{{part}}\n\nOriginal paragraph.\n\n{last}"))
            );
            fs::write(root.join("main.tex"), &main).unwrap();
            fs::write(root.join("bridge.sty"), package).unwrap();
            fs::write(root.join("bridge.bbl"), r"\input{part}").unwrap();
            fs::write(root.join("internal.bbl"), r"\@@input{part.tex}").unwrap();
            fs::write(
                root.join("helper.tex"),
                r"\newcommand{\again}{\input{part}}",
            )
            .unwrap();
            fs::write(root.join("other.tex"), "Other.").unwrap();
            fs::write(root.join("part.tex"), "First.").unwrap();
            history::capture(root, history::ARXIV_ORIGINAL).unwrap();
            let edits = [
                edit(root, "part.tex", "First.", "Second."),
                edit(root, "main.tex", "Original paragraph.", "New paragraph."),
            ];
            let answer = extract(root, Some("main.tex"), &edits).unwrap().unwrap();
            fs::write(
                root.join("main.tex"),
                main.replace("Original paragraph.", "New paragraph."),
            )
            .unwrap();
            fs::write(root.join("part.tex"), "Second.").unwrap();
            let recovery = original(root, Some("main.tex")).unwrap().unwrap();
            for plan in [answer, recovery.version] {
                assert_eq!(plan.complete, complete, "{package} {last}");
            }
        }
    }

    #[test]
    fn reads_in_recognized_test_arms_are_uncertain_on_both_paths() {
        let check = |body: &str, active: &str, expected: bool| {
            let project = source::Staging::new(&std::env::temp_dir()).unwrap();
            let root = project.path();
            fs::create_dir(root.join(".research")).unwrap();
            fs::write(root.join(".research/papertok-source"), "arxiv").unwrap();
            fs::write(root.join("main.tex"), document(body)).unwrap();
            fs::write(root.join("active.tex"), active).unwrap();
            fs::write(root.join("part.tex"), "Original paragraph.").unwrap();
            history::capture(root, history::ARXIV_ORIGINAL).unwrap();
            let edits = [edit(
                root,
                "part.tex",
                "Original paragraph.",
                "New paragraph.",
            )];
            let answer = extract(root, Some("main.tex"), &edits).unwrap().unwrap();
            fs::write(root.join("part.tex"), "New paragraph.").unwrap();
            let recovered = original(root, Some("main.tex")).unwrap().unwrap();
            for plan in [answer, recovered.version] {
                assert_eq!(plan.complete, expected, "{body} {active}");
                if expected {
                    assert!(
                        plan.units.iter().any(|unit| {
                            unit.path == "part.tex"
                                && unit.new_text.as_deref() == Some("New paragraph.")
                        }),
                        "{body} {active}"
                    );
                }
            }
        };
        for body in [
            "\\ifstrequal {a}\n \n{\\input{part}}{}{}\\input{active}",
            "\\ifstrequal a%test\n\n{\\input{part}}{}{}\\input{active}",
            "\\ifstrequal a\n\t\n{\\input{part}}{}{}\\input{active}",
            "\\ifstrequal a\r\n\r\n{\\input{part}}{}{}\\input{active}",
            "\\ifblank{x}{a}\n\n{b}\\input{part}",
            "\\settowidth{\\w}\r\n \t\r\n{x}\\input{part}",
            "\\phantom\n\n{x}\\input{part}",
            r"\ifstrequal é{\input{part}}{}\par\input{active}",
            r"\ifstrequal é{\input{part}}{}{}\input{active}",
            r"\ifblank{}é{}\input{part}",
            r"\phantom é\input{part}",
            "\\ifblank \u{a0} {a}{b}\\input{part}",
            "\\ifblank \u{2003} {a}{b}\\input{part}",
            r"\ifundef\étude{}{\input{part}}\input{active}",
            r"\ifstrequal\étude{\étude}{}{\input{part}}\input{active}",
            r"\ifstrequal\αβ{\αβ}{}{\input{part}}\input{active}",
            r"\newcommand{\éa}{\relax}\ifblank{}\éa{\input{part}}\input{active}",
            r"\newlength{\él}\settowidth\él{\input{part}}\input{active}",
            r"\newcommand{\café}{\relax}\ifblank{}\café{\input{part}}\input{active}",
            "\\newcommand{\\cafe\u{301}}{\\relax}\\ifblank{}\\cafe\u{301}{\\input{part}}\\input{active}",
            "\\ifstrequal\\cafe\u{301}{\\cafe\u{301}}{}{\\input{part}}\\input{active}",
            "\\newlength{\\cafe\u{301}}\\settowidth\\cafe\u{301}{\\input{part}}\\input{active}",
            "\\ifblank\\foo\u{a0}{}{}\\input{part}",
            "\\ifblank\\foo\u{2003}{}{}\\input{part}",
            r"\ifstrequal\café{\café}{}{\input{part}}\input{active}",
            r"\newlength{\café}\settowidth\café{\input{part}}\input{active}",
            r"\ifblank@{\input{part}}{\input{active}}",
            r"\notblank@{\input{active}}{\input{part}}",
            r"\phantom@x{a}\input{part}",
            r"\ifblank{x}\café\b\input{part}",
            r"\ifstrequal \foo@{yes}{no}\input{part}",
            r"\ifblank{x}\a\input{part}",
            r"\ifblank{x}\@input{part}\relax",
            r"\ifblank{x}\phantom\b\input{part}",
            r"\ifblank{x}\a\ifbool{draft}{}{}\input{part}",
            r"\ifblank{x}\a\foo@bar\input{part}",
            r"\texorpdfstring{x}\café\input{part}",
        ] {
            check(body, r"Original \rule{0pt}{1em}paragraph.", false);
        }
        for body in [
            "\\ifstrequal {a}\n  {b}\n{yes}\n{no}\\input{part}",
            "\\ifstrequal a\n%test\n{\\input{part}}{}{}",
            "\\ifstrequal {a}\r\n\t{b}\r\n{yes}\r\n{no}\\input{part}",
            "\\ifstrequal {a}{b}{yes}{no}\n\n\\input{part}",
            r"\ifstrequal{é}{é}{}{}\input{part}",
            r"\phantom{é}\input{part}",
            r"\settowidth{\w}{Größe}\input{part}",
            r"\ifdef{\foo}{Sí}{No}\input{part}",
            r"\phantom{中文}\input{part}",
            r"\LaTeXé\input{part}",
            r"\newbool{draft}\ifbool{draft}\onecolumn\twocolumn\input{part}",
            r"\ifnumgreater{2}{1}\small\normalsize\input{part}",
            r"\ifthenelse[option]{test}{\input{part}}{Other}",
            r"\ifblank{x} {yes} X {no}\input{part}",
            r"\ifdef\x\a\b{\input{part}}",
            r"\makeatletter\foo@bar\makeatother\input{part}",
            r"\makeatletter\foo@bar\@input{part.tex}\makeatother",
            r"{\ifblank@{a}{b}}\input{part}",
        ] {
            check(body, "", true);
        }
        for body in [
            r"\ifstrequal \foo@{\input{part}}{\input{active}}",
            r"\ifstrequal \@x{\input{part}}{\input{active}}",
            r"\ifdef\café{\input{part}}{\input{active}}",
            "\\ifblank \u{a0}{\\input{part}}{\\input{active}}",
            "\\ifblank \u{2003}{\\input{part}}{\\input{active}}",
            r"\settowidth{\mywidth}{\input{part}}\input{active}",
            r"\phantom{\input{part}}\input{active}",
            r"\texorpdfstring{\input{active}}{\input{part}}",
        ] {
            check(body, r"Original \rule{0pt}{1em}paragraph.", false);
        }
        for body in [
            r"\ifdef\notdefinedhere{\input{part}}{\input{active}}",
            r"\ifnumcomp{3}<{2}{\input{part}}{\input{active}}",
            r"\ifdef{\notdefinedhere}{\input{part}}{\input{active}}",
            r"\ifnumcomp{3}{<}{2}{\input{part}}{\input{active}}",
        ] {
            check(body, r"Original {\color{red}paragraph.}", false);
        }
        for active in [
            r"{\color{red}Original paragraph.}",
            r"\phantom{Hidden words}Original paragraph.",
            r"\hypertarget{test}{Original paragraph.}",
            r"\ifthenelse{1=1}{Original paragraph.}{Alternate paragraph.}",
            r"\IfFileExists{main.tex}{Original paragraph.}{Alternate paragraph.}",
            r"\raisebox{0pt}{Original paragraph.}",
            r"Original paragraph.\index{Results}",
        ] {
            check(
                r"\ifthenelse{1=2}{\input{part}}{\input{active}}",
                active,
                false,
            );
        }
        for body in [
            r"\ifnumcomp 3 = 2 {Other}{\input{part}}",
            "\\ifnumcomp{3}% ignore }\n > 2 {\\input{part}}{Other}",
            r"\ifstrequal α\%{Other}{\input{part}}",
            r"{\ifstrequal{a}\input{part}}",
            r"\ifthenelse{test}{\input{part}}",
            r"\ifblank{\input{part}}{only one arm}",
            r"\hphantom{\textbf{\input{part}}}",
            r"\vphantom{\input{part}}",
            r"\settoheight{\myheight}{\input{part}}",
            r"\settodepth\mydepth{\input{part}}",
            r"\texorpdfstring{\input{part}}{text}",
            r"\IfFileExists{test}{Other}{\input{part}}",
            r"\ifstrempty{text}{\mbox{\input{part}}}{Other}",
            r"\ifstrequal{a}{b}{Other}{\input{part}}",
            r"\ifdef{\example}{\input{part}}{Other}",
            r"\ifcsdef{example}{Other}{\input{part}}",
            r"\ifbool{draft}{\textbf{\input{part}}}{Other}",
            r"\iftoggle{draft}{Other}{\input{part}}",
            r"\notbool{draft}{\input{part}}{Other}",
            r"\nottoggle{draft}{Other}{\input{part}}",
            r"\ifnumcomp{1}{<}{2}{\input{part}}{Other}",
            "\\ifblank{a}% ignore }\n {Other} {\\input{part}}",
            r"\ifthenelse{\ifblank{x}{a}{b}}{Other}{\input{part}}",
            r"\ifthenelse{\ifblank{x}{\input{part}}{b}}{Other}{End}",
        ] {
            check(body, "", false);
        }
        for body in [
            "\\custom* [option] {Other}% ignore }\n {\\input{part}}",
            r"\custom[\input{part}]{Other}",
            r"\textcolor{\input{part}}{Other}",
            r"\textbf{\custom{\input{part}}}",
            r"{\ifstrequal{a}}{\input{part}}{Other}",
            r"\ifdef{\ifblank}{}{}\input{part}",
            r"\ifthenelse{\isundefined{\ifblank}}{}{}\input{part}",
            r"\ifundef{\ifnumcomp}{}{}\input{part}",
            r"\newrobustcmd{\mytest}{\ifblank}\input{part}",
            r"\texttt{\string\ifblank}\input{part}",
            "\\ifdef{\\ifblank % ignore }\n }{}{}\\input{part}",
            r"\input{part}\ifblank",
            r"{\ifblank{a}{b} \verb|}|} \input{part}",
            r"\phantom{x}\input{part}",
            r"\settowidth{\mywidth}{text}\input{part}",
            r"\texorpdfstring{x}{y}\input{part}",
            r"\sbox{\sample}{\input{part}}\usebox{\sample}",
            r"\ifstrequal{a}{b}{yes}{no}{\input{part}}",
            r"\ifdef\notdefinedhere{yes}{no}\input{part}",
            r"\ifnumcomp{3}<{2}{yes}{no} {\input{part}}",
            r"\ifstrequal X{\input{part}}{yes}{no}",
            r"\ifblank{\input{part}}{yes}{no}",
            r"\vspace{2pt}
{\input{part}}",
            r"\begin{verbatim}
[0,1)
\end{verbatim}

\input{part}",
            "\\verb[foo[\n\n\\input{part}",
            "$f:X\\to [0,1)$\n\n\\input{part}",
            r"$f\colon [0,1)\to X$ {\input{part}}",
            r"$x\sim [0,1)$ {\input{part}}",
            r"\[ [0,1) \] {\input{part}}",
            r"{\input{part}}",
            r"$x \in [0,1)$ then \input{part}",
            r"\textbf{\input{part}}",
            r"\begin{figure}\centering\resizebox{\linewidth}{!}{\input{part}}\end{figure}",
            r"\textcolor{red}{\raisebox{0pt}[1pt]{\input{part}}}",
        ] {
            check(body, "", true);
        }
    }

    fn check_usage(package: &str, body: &str, complete: bool) {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        fs::create_dir(root.join(".research")).unwrap();
        fs::write(root.join(".research/papertok-source"), "arxiv").unwrap();
        fs::write(
            root.join("main.tex"),
            format!("\\usepackage{{local}}\n{}", document(r"\input{part}")),
        )
        .unwrap();
        fs::write(root.join("local.sty"), package).unwrap();
        fs::write(root.join("other.tex"), "Other.").unwrap();
        let text = format!("{body}\n\nOriginal paragraph.");
        fs::write(root.join("part.tex"), &text).unwrap();
        history::capture(root, history::ARXIV_ORIGINAL).unwrap();
        let edits = [edit(
            root,
            "part.tex",
            "Original paragraph.",
            "New paragraph.",
        )];
        let answer = extract(root, Some("main.tex"), &edits).unwrap().unwrap();
        fs::write(root.join("part.tex"), text.replace("Original", "New")).unwrap();
        let recovery = original(root, Some("main.tex")).unwrap().unwrap();
        for plan in [answer, recovery.version] {
            assert_eq!(plan.complete, complete, "{package} {body}");
        }
    }

    #[test]
    fn braced_tests_do_not_open_a_switch() {
        check_usage(
            r"\def\choose{\ifcustom{test}{yes}{no}}",
            r"\choose\ifcustom{a}{b}{c}",
            true,
        );
        check_usage(r"\newif\ifcustom", r"\ifcustom{a}", false);
        check_usage("", r"\ifdefined{a}", false);
        check_usage("", r"\unless\iftrue{a}", false);
        check_usage("", r"\unless\ifcustom{a}", false);
        check_usage("", r"\ifcustom", false);
        check_usage("", r"\newif\ifcustom\ifcustom{a}\fi", true);
    }

    #[test]
    fn conditional_aliases_require_an_execution_site() {
        let package = r"\newif\ifdraft\let\Draft\ifdraft\def\Indirect{\Draft}\def\Balanced{\Indirect yes\fi}\def\Close{\fi}";
        check_usage(package, "", true);
        check_usage(
            r"\let\Draft\ifdraft\def\Other{\Draft}",
            r"\newcommand{\nc}{\newcommand}\nc{\rnc}{\renewcommand}",
            true,
        );
        check_usage(package, r"\Balanced", true);
        for body in [r"\Draft", r"\Indirect", r"\Close"] {
            check_usage(package, body, false);
        }
    }

    #[test]
    fn a_local_literal_name_matters_when_the_environment_opens() {
        check_usage(
            r"\newcommand{\comment}[1]{Note #1}",
            r"\comment{Text}",
            true,
        );
        check_usage(r"\newenvironment{comment}{}{}", "", true);
        check_usage(
            r"\newenvironment{comment}{}{}",
            r"\begin{comment}Text\end{comment}",
            false,
        );
    }

    #[test]
    fn only_executed_inputs_can_order_changed_files() {
        for (prefix, body, complete) in [
            (r"\includeonly{other}", r"\include{part}", false),
            (r"\includeonly{other,part}", r"\include{part}", true),
            (r"\includeonly{other}", r"\input{part}", true),
            (r"\includeonly{\which}", r"\include{part}", false),
            (
                "",
                r"\newcommand{\again}{\input{part}}\again\par\again",
                false,
            ),
            ("", r"\loop\input{part}\ifnum0<2\repeat", false),
            (
                "",
                r"\loop\loop\ifnum0<2\repeat\ifnum0<2\repeat\input{part}",
                true,
            ),
            (
                r"\includeonly{part}",
                r"\input{part}\include{part.tex}",
                false,
            ),
            (
                r"\includeonly{part.tex}",
                r"\input{part}\include{part}",
                false,
            ),
            (r"\includeonly{part}", r"\input{part}\include{./part}", true),
        ] {
            let project = source::Staging::new(&std::env::temp_dir()).unwrap();
            let root = project.path();
            fs::create_dir(root.join(".research")).unwrap();
            fs::write(root.join(".research/papertok-source"), "arxiv").unwrap();
            fs::write(
                root.join("main.tex"),
                format!("{prefix}\n{}", document(body)),
            )
            .unwrap();
            fs::write(root.join("part.tex"), "First.").unwrap();
            history::capture(root, history::ARXIV_ORIGINAL).unwrap();
            let edits = [edit(root, "part.tex", "First.", "Second.")];
            let answer = extract(root, Some("main.tex"), &edits).unwrap().unwrap();
            fs::write(root.join("part.tex"), "Second.").unwrap();
            let recovery = original(root, Some("main.tex")).unwrap().unwrap();
            for plan in [answer, recovery.version] {
                assert_eq!(plan.complete, complete, "{prefix} {body}");
            }
        }
    }

    #[test]
    fn a_changed_retained_file_needs_a_visit_on_both_sides() {
        let with = document("First.\n\\input{part}\nLast.");
        let without = document("First.\n\nLast.");
        for (old, new) in [(&with, &without), (&without, &with)] {
            let project = source::Staging::new(&std::env::temp_dir()).unwrap();
            let root = project.path();
            fs::create_dir(root.join(".research")).unwrap();
            fs::write(root.join(".research/papertok-source"), "arxiv").unwrap();
            fs::write(root.join("main.tex"), old).unwrap();
            fs::write(root.join("part.tex"), "Old result.").unwrap();
            history::capture(root, history::ARXIV_ORIGINAL).unwrap();
            fs::write(root.join("main.tex"), new).unwrap();
            fs::write(root.join("part.tex"), "Changed result.").unwrap();
            assert!(
                !original(root, Some("main.tex"))
                    .unwrap()
                    .unwrap()
                    .version
                    .complete
            );
        }
    }

    #[test]
    fn recovery_refuses_conditional_prose_in_a_new_input() {
        let project = imported("arxiv", history::ARXIV_ORIGINAL, &document("Printed."));
        let root = project.path();
        fs::write(root.join("main.tex"), document("Printed.\n\\input{part}")).unwrap();
        fs::write(root.join("part.tex"), r"\ifdraft Hidden words.\fi").unwrap();
        let recovery = original(root, Some("main.tex")).unwrap().unwrap();
        assert!(!recovery.version.complete);
    }

    #[test]
    fn a_retained_input_cannot_gain_or_lose_its_target_in_recovery() {
        for added in [true, false] {
            let project = source::Staging::new(&std::env::temp_dir()).unwrap();
            let root = project.path();
            fs::create_dir(root.join(".research")).unwrap();
            fs::write(root.join(".research/papertok-source"), "arxiv").unwrap();
            fs::write(root.join("main.tex"), document(r"\input{part}")).unwrap();
            if added {
                fs::write(root.join("part"), "Previous.").unwrap();
            } else {
                fs::write(root.join("part.tex"), "Previous.").unwrap();
            }
            history::capture(root, history::ARXIV_ORIGINAL).unwrap();
            if added {
                fs::write(root.join("part.tex"), "Current.").unwrap();
            } else {
                fs::remove_file(root.join("part.tex")).unwrap();
            }
            assert!(
                !original(root, Some("main.tex"))
                    .unwrap()
                    .unwrap()
                    .version
                    .complete
            );
        }
    }

    #[test]
    fn original_units_require_an_arxiv_import_and_its_initial_checkpoint() {
        for (kind, reason) in [
            ("overleaf", "Original Overleaf source"),
            ("reconstruction", "Reconstruction scaffold"),
            ("import", "Imported source"),
            ("", "Current source"),
            ("arxiv", "Current source"),
            ("import", "Original arXiv source"),
        ] {
            let project = imported(kind, reason, "Original.");
            assert!(original(project.path(), Some("main.tex"))
                .unwrap()
                .is_none());
        }
        let empty = source::Staging::new(&std::env::temp_dir()).unwrap();
        assert!(original(&empty.path().join("missing"), None)
            .unwrap()
            .is_none());
        fs::create_dir(empty.path().join(".research")).unwrap();
        fs::write(empty.path().join(".research/papertok-source"), "arxiv").unwrap();
        assert!(original(empty.path(), Some("main.tex")).unwrap().is_none());
    }

    #[test]
    fn repeated_body_files_and_preamble_dependencies_refuse_both_plans() {
        for (main, target) in [
            (
                r"\begin{document}\input{part}\par Original paragraph.\par\input{part}\end{document}",
                "part.tex",
            ),
            (
                r"\begin{document}\input{bridge} Original paragraph.\input{./bridge}\end{document}",
                "part.tex",
            ),
            (r"\input{part}\input{body}", "part.tex"),
            (
                r"\input{PART}\begin{document}Original paragraph.\input{part}\end{document}",
                "part.tex",
            ),
            (
                r"\input{dir//part}\begin{document}Original paragraph.\input{dir/part}\end{document}",
                "dir/part.tex",
            ),
            (
                r"\input{./part}\begin{document}Original paragraph.\input{part}\end{document}",
                "part.tex",
            ),
            (
                r"\usepackage{bridge}\begin{document}Original paragraph.\input{part}\end{document}",
                "part.tex",
            ),
            (
                r"\documentclass{local}\begin{document}Original paragraph.\input{part}\end{document}",
                "part.tex",
            ),
            (
                r"\begin{document}Original paragraph.\input{refs.bst}\end{document}",
                "refs.bst",
            ),
            (
                r"\begin{document}Original paragraph.\input{defs.sty}\end{document}",
                "defs.sty",
            ),
        ] {
            let project = source::Staging::new(&std::env::temp_dir()).unwrap();
            let root = project.path();
            fs::create_dir(root.join(".research")).unwrap();
            fs::create_dir(root.join("dir")).unwrap();
            fs::write(root.join(".research/papertok-source"), "arxiv").unwrap();
            fs::write(root.join("main.tex"), main).unwrap();
            fs::write(
                root.join("body.tex"),
                r"\begin{document}Original paragraph.\end{document}",
            )
            .unwrap();
            fs::write(root.join("local.cls"), r"\RequirePackage{bridge}").unwrap();
            for name in ["bridge.sty", "bridge.tex"] {
                fs::write(root.join(name), r"\input{part}").unwrap();
            }
            fs::write(root.join(target), "FooNet sample.").unwrap();
            history::capture(root, history::ARXIV_ORIGINAL).unwrap();
            let body = if main.contains("Original paragraph.") {
                "main.tex"
            } else {
                "body.tex"
            };
            let edits = [
                edit(root, target, "FooNet", "BarNet"),
                edit(root, body, "Original paragraph.", "New paragraph."),
            ];
            let answer = extract(root, Some("main.tex"), &edits).unwrap().unwrap();
            for change in edits {
                let path = root.join(change.path);
                fs::write(
                    &path,
                    fs::read_to_string(&path)
                        .unwrap()
                        .replace(&change.old_text, &change.new_text),
                )
                .unwrap();
            }
            let recovery = original(root, Some("main.tex")).unwrap().unwrap();
            assert!(!answer.complete && !recovery.version.complete, "{main}");
        }
    }

    #[test]
    fn only_a_real_document_body_can_change() {
        for main in [
            "% \\begin{document}\nFirst.",
            r"\begin{verbatim}\begin{document}\end{verbatim}First.",
            r"\begin{document}Body.\end{document}First.",
        ] {
            let project = imported("arxiv", history::ARXIV_ORIGINAL, main);
            let root = project.path();
            let edits = [edit(root, "main.tex", "First.", "Second.")];
            assert!(
                !extract(root, Some("main.tex"), &edits)
                    .unwrap()
                    .unwrap()
                    .complete
            );
            fs::write(root.join("main.tex"), main.replace("First.", "Second.")).unwrap();
            assert!(
                !original(root, Some("main.tex"))
                    .unwrap()
                    .unwrap()
                    .version
                    .complete
            );
        }
    }

    #[test]
    fn a_readable_bibliography_does_not_hide_a_prose_input_with_an_extra_suffix() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        fs::write(root.join("main.tex"), document(r"First.\input{refs.bbl}")).unwrap();
        fs::write(root.join("refs.bbl"), "References.").unwrap();
        let edits = [edit(root, "main.tex", "First.", "Second.")];
        assert!(
            extract(root, Some("main.tex"), &edits)
                .unwrap()
                .unwrap()
                .complete
        );
        fs::write(root.join("refs.bbl.tex"), "First.").unwrap();
        let edits = [edit(root, "refs.bbl.tex", "First.", "Second.")];
        assert!(
            extract(root, Some("main.tex"), &edits)
                .unwrap()
                .unwrap()
                .complete
        );
    }

    #[test]
    fn absent_distribution_inputs_are_optional_only_in_preamble_dependencies() {
        for (prefix, dependency, complete) in [
            (
                r"\documentclass{local}",
                r"\DeclareOption{left}{\input{layout.clo}}",
                true,
            ),
            (
                r"\documentclass{local}",
                r"\DeclareOption{right}{\input{other.clo}}",
                true,
            ),
            (r"\usepackage{local}", r"\input{external}", true),
            (r"\input{local}", r"\include{external.tex}", true),
            (r"\input{external.clo}", "", true),
            (r"\input{external}", "", false),
            (r"\include{external.tex}", "", false),
            (
                r"\documentclass{local}\input{external}",
                r"\input{external}",
                false,
            ),
            (r"\documentclass{local}", r"\input{bad.clo}", false),
            (r"\documentclass{local}", r"\input{../external.clo}", false),
            (r"\documentclass{local}", r"\input{directory.clo}", false),
        ] {
            let project = source::Staging::new(&std::env::temp_dir()).unwrap();
            let root = project.path();
            fs::create_dir(root.join(".research")).unwrap();
            fs::write(root.join(".research/papertok-source"), "arxiv").unwrap();
            for name in ["local.cls", "local.sty", "local.tex"] {
                fs::write(root.join(name), dependency).unwrap();
            }
            fs::write(root.join("bad.clo"), [255]).unwrap();
            fs::create_dir(root.join("directory.clo")).unwrap();
            let old = format!("{prefix}\n{}", document("Old paragraph."));
            fs::write(root.join("main.tex"), &old).unwrap();
            history::capture(root, history::ARXIV_ORIGINAL).unwrap();
            let edits = [edit(root, "main.tex", "Old paragraph.", "New paragraph.")];
            let publication = extract(root, Some("main.tex"), &edits).unwrap().unwrap();
            fs::write(root.join("main.tex"), old.replace("Old", "New")).unwrap();
            let recovery = original(root, Some("main.tex")).unwrap().unwrap();
            for answer in [publication, recovery.version] {
                assert_eq!(answer.complete, complete, "{prefix} {dependency}");
            }
        }
    }

    #[test]
    fn recovery_refuses_a_deleted_dependency_also_read_in_the_body() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        fs::create_dir(root.join(".research")).unwrap();
        fs::write(root.join(".research/papertok-source"), "arxiv").unwrap();
        fs::write(root.join("local.cls"), r"\input{part}").unwrap();
        fs::write(root.join("part.tex"), "Middle.").unwrap();
        fs::write(
            root.join("main.tex"),
            r"\documentclass{local}\begin{document}First.\input{part}\end{document}",
        )
        .unwrap();
        history::capture(root, history::ARXIV_ORIGINAL).unwrap();
        fs::remove_file(root.join("part.tex")).unwrap();
        fs::write(
            root.join("main.tex"),
            r"\documentclass{local}\begin{document}First.\end{document}",
        )
        .unwrap();
        assert!(
            !original(root, Some("main.tex"))
                .unwrap()
                .unwrap()
                .version
                .complete
        );
    }

    #[test]
    fn preamble_prose_is_paired_before_uncheckpointed_body_changes() {
        for (extra, abstract_text, complete) in [
            ("", "New abstract", true),
            ("", "Old title", true),
            (r"\newcommand{\x}{New}", "New abstract", false),
            ("", r"New abstract \def\x{New}", false),
            ("", " New abstract", false),
        ] {
            let paper = |title: &str, summary: &str, macros: &str, body: &str| {
                format!(
                    r"\title[Short]{{{title}}}\abstract{{{summary}}}{macros}{}",
                    document(body)
                )
            };
            let old = paper(
                "Old title",
                "Old abstract",
                r"\newcommand{\x}{Old}",
                "Old paragraph.",
            );
            let new = paper(
                "New title",
                abstract_text,
                if extra.is_empty() {
                    r"\newcommand{\x}{Old}"
                } else {
                    extra
                },
                "New paragraph.",
            );
            let project = imported("arxiv", history::ARXIV_ORIGINAL, &old);
            let root = project.path();
            let edits = [edit(root, "main.tex", &old, &new)];
            let publication = extract(root, Some("main.tex"), &edits).unwrap().unwrap();
            fs::write(root.join("main.tex"), &new).unwrap();
            let recovery = original(root, Some("main.tex")).unwrap().unwrap();
            for answer in [publication, recovery.version] {
                assert_eq!(answer.complete, complete, "{new}");
                if complete {
                    let units = &answer.units;
                    assert_eq!(units[0].old_text, r"\title[Short]{");
                    assert_eq!(units[2].old_text, r"}\abstract{");
                    assert!(units[4].old_text.starts_with('}'));
                    for index in [0, 2, 4] {
                        assert!(
                            units[index].kind == Kind::Frozen && units[index].new_text.is_none()
                        );
                    }
                    assert_eq!(
                        units
                            .iter()
                            .filter(|u| u.kind == Kind::Prose)
                            .map(|u| (u.old_text.as_str(), u.proposed()))
                            .collect::<Vec<_>>(),
                        [
                            ("Old title", "New title"),
                            ("Old abstract", abstract_text),
                            ("Old paragraph.", "New paragraph.")
                        ]
                    );
                }
            }
        }
    }

    #[test]
    fn only_the_prose_argument_of_a_top_level_preamble_title_can_change() {
        for (prefix, changed, complete) in [
            (
                r"\iftrue\title{Old title}\fi",
                r"\iftrue\title{New title}\fi",
                false,
            ),
            (r"\title{Old title}", r"\title{New title}", true),
            (
                r"\title[Short]{Old title}",
                r"\title[Short]{New title}",
                true,
            ),
            (r"\title[Old]{Old title}", r"\title[New]{New title}", false),
            (
                r"\title{Old title}\newcommand{\x}{Old}",
                r"\title{New title}\newcommand{\x}{New}",
                false,
            ),
            (
                r"\title{Old title \def\x{Old}}",
                r"\title{New title \def\x{Old}}",
                false,
            ),
            (
                r"\newcommand{\x}{\title{Old title}}",
                r"\newcommand{\x}{\title{New title}}",
                false,
            ),
            (
                r"\begingroup\title{Old title}\endgroup",
                r"\begingroup\title{New title}\endgroup",
                false,
            ),
        ] {
            let old = format!("{prefix}\n{}", document("Old paragraph."));
            let new = format!("{changed}\n{}", document("New paragraph."));
            let project = imported("arxiv", history::ARXIV_ORIGINAL, &old);
            let root = project.path();
            let edits = [edit(root, "main.tex", &old, &new)];
            let publication = extract(root, Some("main.tex"), &edits).unwrap().unwrap();
            fs::write(root.join("main.tex"), &new).unwrap();
            let recovery = original(root, Some("main.tex")).unwrap().unwrap();
            for answer in [publication, recovery.version] {
                assert_eq!(answer.complete, complete, "{prefix}");
                if complete {
                    let units = &answer.units;
                    assert!(units[0].kind == Kind::Frozen && units[0].old_text.ends_with('{'));
                    assert!(units[1].kind == Kind::Prose);
                    assert_eq!(units[1].old_text, "Old title");
                    assert_eq!(units[1].proposed(), "New title");
                    assert!(units[2].kind == Kind::Frozen && units[2].old_text.starts_with('}'));
                    assert_eq!(units[3].proposed(), "New paragraph.");
                }
            }
        }
    }

    #[test]
    fn preamble_edits_and_inputs_are_incomplete_for_publication_and_recovery() {
        for target in ["main.tex", "macros.tex", "nested.tex"] {
            let project = source::Staging::new(&std::env::temp_dir()).unwrap();
            let root = project.path();
            fs::create_dir(root.join(".research")).unwrap();
            fs::write(root.join(".research/papertok-source"), "arxiv").unwrap();
            fs::write(root.join("main.tex"), "\\newcommand{\\method}{First}\n\\input{macros}\n\\begin{document}\nBody.\n\\input{nested}\n\\end{document}").unwrap();
            fs::write(
                root.join("macros.tex"),
                "\\newcommand{\\other}{First}\n\\input{nested}",
            )
            .unwrap();
            fs::write(root.join("nested.tex"), "First.").unwrap();
            history::capture(root, history::ARXIV_ORIGINAL).unwrap();
            let body = edit(root, "main.tex", "Body.", "New body.");
            assert!(
                extract(root, Some("main.tex"), std::slice::from_ref(&body))
                    .unwrap()
                    .unwrap()
                    .complete
            );
            let edits = [body, edit(root, target, "First", "Second")];
            assert!(
                !extract(root, Some("main.tex"), &edits)
                    .unwrap()
                    .unwrap()
                    .complete,
                "{target}"
            );
            for change in edits {
                let path = root.join(change.path);
                let text = fs::read_to_string(&path)
                    .unwrap()
                    .replace(&change.old_text, &change.new_text);
                fs::write(path, text).unwrap();
            }
            assert!(
                !original(root, Some("main.tex"))
                    .unwrap()
                    .unwrap()
                    .version
                    .complete,
                "{target}"
            );
        }
    }

    #[test]
    fn recovery_ignores_only_the_generated_support_and_its_exact_input() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        fs::write(root.join("main.tex"), "\\documentclass{article}\n\\begin{document}\nA precise scientific observation.\n\\end{document}").unwrap();
        project::open(root).unwrap();
        fs::write(root.join(".research/papertok-source"), "arxiv").unwrap();
        history::capture(root, history::ARXIV_ORIGINAL).unwrap();
        let statuses = reader_annotations::sync_for_tests(
            root,
            serde_json::json!([{
                "id":"placed", "quote":"A precise scientific observation", "color":"yellow",
                "kind":"user", "level":"full-text", "language":"en", "sectionId":"body", "paragraphIndex":0
            }]),
        );
        assert_eq!(statuses, [("placed".to_string(), "applied".to_string())]);
        let current = || original(root, Some("main.tex")).unwrap().unwrap().version;
        let version = current();
        assert!(version.complete);
        assert!(version.units.iter().all(|u| u.path == "main.tex"));
        let main = root.join("main.tex");
        let text = fs::read_to_string(&main).unwrap();
        fs::write(&main, text.replace("\\input{", "\\input {")).unwrap();
        assert!(!current().complete);
        fs::write(main, text).unwrap();
        let support = root.join(reader_annotations::SUPPORT);
        let mut content = fs::read_to_string(&support).unwrap();
        content.push_str("\\newcommand{\\extra}{Changed}");
        fs::write(support, content).unwrap();
        assert!(!current().complete);
    }

    #[test]
    fn unreadable_includes_before_or_after_changes_are_incomplete() {
        for literal in [
            "missing.bbl",
            "latin.bbl",
            "latin",
            "../outside",
            "directory",
            "missing",
        ] {
            let project = source::Staging::new(&std::env::temp_dir()).unwrap();
            let root = project.path();
            fs::create_dir(root.join(".research")).unwrap();
            fs::write(root.join(".research/papertok-source"), "arxiv").unwrap();
            fs::write(root.join("latin.tex"), b"\xff").unwrap();
            fs::write(root.join("latin.bbl"), b"\xff").unwrap();
            fs::create_dir(root.join("directory.tex")).unwrap();
            fs::write(
                root.join("main.tex"),
                format!(
                    "\\begin{{document}}\n\\input{{{literal}}}\n\\input{{body}}\n\\end{{document}}"
                ),
            )
            .unwrap();
            fs::write(root.join("body.tex"), "First.").unwrap();
            history::capture(root, history::ARXIV_ORIGINAL).unwrap();
            let edits = [edit(root, "body.tex", "First.", "Second.")];
            assert!(
                !extract(root, Some("main.tex"), &edits)
                    .unwrap()
                    .unwrap()
                    .complete,
                "{literal}"
            );
            fs::write(
                root.join("main.tex"),
                format!(
                    "\\begin{{document}}\n\\input{{body}}\n\\input{{{literal}}}\n\\end{{document}}"
                ),
            )
            .unwrap();
            assert!(
                !extract(root, Some("main.tex"), &edits)
                    .unwrap()
                    .unwrap()
                    .complete,
                "{literal}"
            );
            fs::write(
                root.join("main.tex"),
                format!(
                    "\\begin{{document}}\n\\input{{{literal}}}\n\\input{{body}}\n\\end{{document}}"
                ),
            )
            .unwrap();
            fs::write(root.join("body.tex"), "Second.").unwrap();
            assert!(
                !original(root, Some("main.tex"))
                    .unwrap()
                    .unwrap()
                    .version
                    .complete,
                "{literal}"
            );
        }
    }

    #[test]
    fn changed_binary_files_are_incomplete_and_damaged_blobs_fail_recovery() {
        let project = imported("arxiv", history::ARXIV_ORIGINAL, &document("Before."));
        let root = project.path();
        fs::write(root.join("image.bin"), [0, 255]).unwrap();
        assert!(
            !original(root, Some("main.tex"))
                .unwrap()
                .unwrap()
                .version
                .complete
        );
        fs::write(root.join("main.tex"), document("After.")).unwrap();
        fs::write(
            root.join(".research/papertok-history/blobs")
                .join(digest(document("Before.").as_bytes())),
            "Broken.",
        )
        .unwrap();
        assert!(original(root, Some("main.tex")).is_err());
    }

    #[test]
    fn extraction_requires_a_bounded_edit_set() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        fs::write(root.join("main.tex"), "First.").unwrap();
        assert!(extract(root, Some("main.tex"), &[]).is_err());
        let edits = vec![edit(root, "main.tex", "First.", "Next."); 1025];
        let error = extract(root, Some("main.tex"), &edits).err().unwrap();
        assert!(error.contains("1,024"));
    }

    #[test]
    fn original_translation_and_rewrite_use_the_first_source_and_current_build_revision() {
        let old = "First.\r\n\r\nSecond.";
        let project = imported("arxiv", "Original arXiv source", &document(old));
        let root = project.path();
        for (new, changes) in [
            ("Un.\r\n\r\nDeux.", 2),
            ("First.\r\n\r\nMore.\r\n\r\nLast.", 1),
        ] {
            fs::write(root.join("main.tex"), document(new)).unwrap();
            let answer = original(root, Some("main.tex")).unwrap().unwrap();
            assert!(answer.version.complete);
            assert_eq!(
                answer.source_revision,
                reader::source_revision(root, "main.tex").unwrap()
            );
            let units = &answer.version.units;
            assert_eq!(
                units.iter().filter(|u| u.new_text.is_some()).count(),
                changes
            );
            assert_eq!(
                units
                    .iter()
                    .map(|u| u.old_text.as_str())
                    .collect::<String>(),
                document(old)
            );
            assert_eq!(
                units.iter().map(VersionUnit::proposed).collect::<String>(),
                document(new)
            );
            history::capture(root, "Edited source").unwrap();
        }
    }

    #[test]
    fn added_and_removed_files_need_a_place_in_reading_order() {
        let plain = "First.\n\nLast.";
        let included = "First.\n\\input{body}\nLast.";
        for added in [true, false] {
            let project = source::Staging::new(&std::env::temp_dir()).unwrap();
            let root = project.path();
            fs::create_dir(root.join(".research")).unwrap();
            fs::write(root.join(".research/papertok-source"), "arxiv").unwrap();
            let write = |with_body| {
                fs::write(
                    root.join("main.tex"),
                    document(if with_body { included } else { plain }),
                )
                .unwrap();
                if with_body {
                    fs::write(root.join("body.tex"), "Middle.").unwrap();
                } else if root.join("body.tex").exists() {
                    fs::remove_file(root.join("body.tex")).unwrap();
                }
            };
            write(!added);
            history::capture(root, "Original arXiv source").unwrap();
            write(added);
            let answer = original(root, Some("main.tex")).unwrap().unwrap();
            assert!(
                answer.version.complete,
                "{}",
                serde_json::to_string(&answer).unwrap()
            );
            let units = answer.version.units;
            let position = units.iter().position(|u| u.path == "body.tex").unwrap();
            assert_eq!(units[1].old_text, "First.");
            assert_eq!(units[units.len() - 2].old_text, "Last.");
            assert_eq!(units[position].old_text, if added { "" } else { "Middle." });
            assert_eq!(
                units[position].proposed(),
                if added { "Middle." } else { "" }
            );
            fs::write(root.join("unreachable.tex"), "Appendix.").unwrap();
            assert!(
                !original(root, Some("main.tex"))
                    .unwrap()
                    .unwrap()
                    .version
                    .complete
            );
        }
    }

    #[test]
    fn translation_pairs_paragraphs_and_preserves_every_byte() {
        let answer = replacement(
            "First paragraph.\r\n\r\nSecond paragraph.\r\n\r\nUnchanged.\r\n",
            "Premier paragraphe.\r\n\r\nDeuxième paragraphe.\r\n\r\nUnchanged.\r\n",
        );
        assert!(answer.complete);
        let units = serde_json::to_value(answer).unwrap();
        let units = &units["units"].as_array().unwrap()[1..];
        assert_eq!(units[0]["newText"], "Premier paragraphe.");
        assert_eq!(units[1]["kind"], "frozen");
        assert_eq!(units[2]["newText"], "Deuxième paragraphe.");
        assert_eq!(units[4]["oldText"], "Unchanged.");
        for index in [1, 3, 4, 5] {
            assert!(units[index].get("newText").is_none());
        }
    }

    #[test]
    fn added_paragraph_collapses_the_differing_run() {
        let answer = replacement("Before.\n\nOld.", "Before.\n\nNew.\n\nAnother.");
        assert!(answer.complete);
        let changed: Vec<_> = answer
            .units
            .iter()
            .filter(|u| u.new_text.is_some())
            .collect();
        assert_eq!(changed.len(), 1);
        assert_eq!(changed[0].old_text, "Old.");
        assert_eq!(changed[0].proposed(), "New.\n\nAnother.");
        assert!(changed[0].kind == Kind::Prose);
    }

    #[test]
    fn equation_change_keeps_its_frozen_kind() {
        let answer = replacement("Before.\n\\[x\\]\nAfter.", "Before.\n\\[y\\]\nAfter.");
        assert!(answer.complete);
        let changed: Vec<_> = answer
            .units
            .iter()
            .filter(|u| u.new_text.is_some())
            .collect();
        assert_eq!(changed.len(), 1);
        assert!(changed[0].kind == Kind::Frozen);
    }

    #[test]
    fn unscannable_source_uses_exact_edits_with_frozen_gaps() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        let old = "A passage. \\iffalse unfinished";
        fs::write(root.join("main.tex"), old).unwrap();
        let edits = [edit(root, "main.tex", "passage", "sentence")];
        let answer = extract(root, Some("main.tex"), &edits).unwrap().unwrap();
        assert!(!answer.complete);
        assert_eq!(answer.units.len(), 3);
        assert!(answer.units[0].kind == Kind::Frozen && answer.units[2].kind == Kind::Frozen);
        assert_eq!(answer.units[1].old_text, "passage");
        assert_eq!(
            answer
                .units
                .iter()
                .map(VersionUnit::proposed)
                .collect::<String>(),
            "A sentence. \\iffalse unfinished"
        );
    }

    #[test]
    fn stale_missing_and_ambiguous_edits_are_refused() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        fs::write(root.join("main.tex"), "One. Two. Two.").unwrap();
        let mut stale = edit(root, "main.tex", "One", "First");
        stale.expected_revision.clear();
        for change in [
            stale,
            edit(root, "main.tex", "Three", "Third"),
            edit(root, "main.tex", "Two", "Second"),
        ] {
            assert!(extract(root, Some("main.tex"), &[change]).is_err());
        }
    }

    #[test]
    fn unchanged_body_files_preserve_bytes_and_duplicate_passages_in_order() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        fs::create_dir(root.join(".research")).unwrap();
        fs::write(root.join(".research/papertok-source"), "arxiv").unwrap();
        let main = document("First.\n\n\\input{visible}\n\n\\input{part}\n\nLast.");
        let visible = "Original paragraph.\r\n";
        for (path, text) in [
            ("main.tex", main.as_str()),
            ("visible.tex", visible),
            ("part.tex", "Original paragraph."),
        ] {
            fs::write(root.join(path), text).unwrap();
        }
        history::capture(root, history::ARXIV_ORIGINAL).unwrap();
        let publication = extract(
            root,
            Some("main.tex"),
            &[edit(root, "part.tex", "Original", "New")],
        )
        .unwrap()
        .unwrap();
        fs::write(root.join("part.tex"), "New paragraph.").unwrap();
        let recovery = original(root, Some("main.tex")).unwrap().unwrap();
        for answer in [publication, recovery.version] {
            assert!(answer.complete);
            assert_eq!(
                answer
                    .units
                    .iter()
                    .filter(|u| u.kind == Kind::Prose)
                    .map(|u| u.proposed())
                    .collect::<Vec<_>>(),
                ["First.", "Original paragraph.", "New paragraph.", "Last."]
            );
            for (file, expected) in [("main.tex", main.as_str()), ("visible.tex", visible)] {
                let mut text = String::new();
                for unit in answer.units.iter().filter(|u| u.path == file) {
                    assert!(unit.new_text.is_none());
                    text.push_str(&unit.old_text);
                }
                assert_eq!(text, expected);
            }
        }
    }

    #[test]
    fn unchanged_bridge_inherits_the_side_of_its_input() {
        for (before, after, complete) in [
            (true, false, false),
            (false, true, false),
            (true, true, true),
        ] {
            let project = source::Staging::new(&std::env::temp_dir()).unwrap();
            let root = project.path();
            fs::create_dir(root.join(".research")).unwrap();
            fs::write(root.join(".research/papertok-source"), "arxiv").unwrap();
            let paper = |include| {
                document(if include {
                    "First.\n\n\\input{bridge}\n\nLast."
                } else {
                    "First.\n\nLast."
                })
            };
            fs::write(root.join("main.tex"), paper(before)).unwrap();
            fs::write(root.join("bridge.tex"), r"\input{part}").unwrap();
            fs::write(root.join("part.tex"), "Old result.").unwrap();
            history::capture(root, history::ARXIV_ORIGINAL).unwrap();
            fs::write(root.join("main.tex"), paper(after)).unwrap();
            fs::write(root.join("part.tex"), "New result.").unwrap();
            assert_eq!(
                original(root, Some("main.tex"))
                    .unwrap()
                    .unwrap()
                    .version
                    .complete,
                complete
            );
        }
    }

    #[test]
    fn configured_comment_environments_refuse_edits_and_reads() {
        for command in ["includecomment", "excludecomment", "specialcomment"] {
            let declaration = format!("\\{command}{{draft}}");
            check_usage(&declaration, r"\begin{draft}Elsewhere.\end{draft}", true);
            check_usage(
                &declaration,
                r"\begin{draft}\input{other}\end{draft}",
                false,
            );
            let text = format!(
                "{declaration}\n{}",
                document("\\begin{draft}\n\nHidden text.\n\n\\end{draft}")
            );
            let project = imported("arxiv", history::ARXIV_ORIGINAL, &text);
            let root = project.path();
            let answer = extract(
                root,
                Some("main.tex"),
                &[edit(root, "main.tex", "Hidden", "Changed")],
            )
            .unwrap()
            .unwrap();
            fs::write(root.join("main.tex"), text.replace("Hidden", "Changed")).unwrap();
            assert!(
                !answer.complete
                    && !original(root, Some("main.tex"))
                        .unwrap()
                        .unwrap()
                        .version
                        .complete
            );
        }
    }

    #[test]
    fn assignments_cannot_consume_a_conditional_closer() {
        check_usage("", r"\ifcustom{}\let\unused\fi", false);
        check_usage("", r"\let\unused\relax", true);
        check_usage(
            r"\def\Draft{\iffalse}\def\Indirect{\Draft}\def\Close{\fi}",
            r"\Indirect",
            false,
        );
        check_usage(
            r"\def\Draft{\iffalse}\def\Indirect{\Draft}\def\Close{\fi}",
            r"\relax",
            true,
        );
    }

    #[test]
    fn inputs_interleave_touched_files_and_unreachable_edits_are_incomplete() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        fs::write(
            root.join("main.tex"),
            document("First.\n\\input{bridge}\nLast."),
        )
        .unwrap();
        fs::write(root.join("bridge.tex"), "\\include{body}").unwrap();
        fs::write(root.join("body.tex"), "Middle.").unwrap();
        let edits = [
            edit(root, "body.tex", "Middle.", "Beta."),
            edit(root, "main.tex", "Last.", "Gamma."),
            edit(root, "main.tex", "First.", "Alpha."),
        ];
        let answer = extract(root, Some("main.tex"), &edits).unwrap().unwrap();
        assert!(answer.complete);
        assert_eq!(
            answer
                .units
                .iter()
                .filter_map(|u| u.new_text.as_deref())
                .collect::<Vec<_>>(),
            ["Alpha.", "Beta.", "Gamma."]
        );
        let bridge = answer
            .units
            .iter()
            .find(|u| u.path == "bridge.tex")
            .unwrap();
        assert_eq!(bridge.old_text, r"\include{body}");
        assert!(bridge.kind == Kind::Frozen && bridge.new_text.is_none());
        fs::write(root.join("bridge.tex"), "Other.").unwrap();
        assert!(
            !extract(root, Some("main.tex"), &edits)
                .unwrap()
                .unwrap()
                .complete
        );
    }

    #[test]
    fn unchanged_chapters_count_against_the_answer_limit() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        fs::create_dir(root.join(".research")).unwrap();
        fs::write(root.join(".research/papertok-source"), "arxiv").unwrap();
        let main = document("First.\n\n\\input{other}");
        fs::write(root.join("main.tex"), &main).unwrap();
        fs::write(root.join("other.tex"), "\"".repeat(TEXT_LIMIT / 2)).unwrap();
        history::capture(root, history::ARXIV_ORIGINAL).unwrap();
        let answer = extract(
            root,
            Some("main.tex"),
            &[edit(root, "main.tex", "First.", "Second.")],
        )
        .unwrap()
        .unwrap();
        assert!(!answer.complete);
        assert_eq!(answer.units.len(), 1);
        assert_eq!(answer.units[0].proposed(), "Second.");
        fs::write(root.join("main.tex"), main.replace("First.", "Second.")).unwrap();
        let recovery = original(root, Some("main.tex")).unwrap().unwrap();
        assert!(!recovery.version.complete && recovery.version.units.is_empty());
    }

    #[test]
    fn repeated_paths_exhaust_the_budget_before_pairing_the_whole_file() {
        let mut budget = Budget(Some(256));
        let parts = [(Kind::Prose, "Paragraph."); 20];
        assert!(pair("chapters/part.tex", &parts, &parts, &mut budget).is_none());
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        let path = format!("{}.tex", "a".repeat(200));
        fs::create_dir(root.join(".research")).unwrap();
        fs::write(root.join(".research/papertok-source"), "arxiv").unwrap();
        fs::write(
            root.join("main.tex"),
            document(&format!("\\input{{{path}}}")),
        )
        .unwrap();
        let content = format!("First.\n\n{}", "Paragraph.\n\n".repeat(20_000));
        fs::write(root.join(&path), &content).unwrap();
        history::capture(root, history::ARXIV_ORIGINAL).unwrap();
        let edits = [edit(root, &path, "First.", "Second.")];
        let answer = extract(root, Some("main.tex"), &edits).unwrap().unwrap();
        assert!(!answer.complete);
        assert_eq!(answer.units.len(), 1);
        assert_eq!(answer.units[0].proposed(), "Second.");
        fs::write(root.join(path), content.replace("First.", "Second.")).unwrap();
        let recovery = original(root, Some("main.tex")).unwrap().unwrap();
        assert!(!recovery.version.complete && recovery.version.units.is_empty());
    }

    #[test]
    fn oversized_answer_returns_only_the_edits() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        // JSON escapes each backslash, so even a file under the editor limit can overflow.
        let old = format!("Before.\n\n%{}", "\\".repeat(4 * 1024 * 1024));
        fs::write(root.join("main.tex"), old).unwrap();
        let edits = [edit(root, "main.tex", "Before.", "After.")];
        let answer = extract(root, Some("main.tex"), &edits).unwrap().unwrap();
        assert!(!answer.complete);
        assert_eq!(answer.units.len(), 1);
        assert_eq!(answer.units[0].old_text, "Before.");
        assert_eq!(answer.units[0].proposed(), "After.");
    }
}
