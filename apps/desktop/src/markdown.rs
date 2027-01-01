//! Markdown, code and diff rendering for chat replies and artifacts.
//!
//! The parser covers what the app writes: paragraphs, headings, lists, task
//! lists, quotes, tables, fenced code, inline code, bold, italic, strike and
//! links. Code blocks get a small syntax highlighter and a copy button.

use std::sync::Arc;

use egui::text::{LayoutJob, TextFormat};
use egui::{Color32, CornerRadius, FontId, Pos2, Rect, Sense, Stroke, StrokeKind, Ui, Vec2};

use crate::icons::Icon;
use crate::state::Action;
use crate::theme::{alpha, font, italic, mix, mono, Theme, Weight};
use crate::widgets::Paint;

pub const BODY: f32 = 15.0;
pub const LEADING: f32 = 1.62;

// ---------------------------------------------------------------------------
// Block parser
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub struct ListItem {
    pub text: String,
    pub children: Vec<String>,
    pub checked: Option<bool>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum MdBlock {
    Paragraph(String),
    Heading(u8, String),
    Code { lang: String, code: String },
    List { ordered: bool, start: usize, items: Vec<ListItem> },
    Quote(String),
    Rule,
    Table { head: Vec<String>, rows: Vec<Vec<String>> },
}

fn is_rule(t: &str) -> bool {
    let s: String = t.chars().filter(|c| !c.is_whitespace()).collect();
    s.len() >= 3 && (s.chars().all(|c| c == '-') || s.chars().all(|c| c == '*') || s.chars().all(|c| c == '_'))
}

fn split_row(line: &str) -> Vec<String> {
    let t = line.trim().trim_start_matches('|').trim_end_matches('|');
    t.split('|').map(|c| c.trim().to_string()).collect()
}

fn is_sep_row(line: &str) -> bool {
    let t = line.trim();
    t.contains('|') && t.chars().all(|c| c == '|' || c == '-' || c == ':' || c == ' ')
}

/// Split inline markdown into styled spans. Recursion depth is bounded by the
/// number of delimiters, so hostile input cannot blow the stack.
fn scan_inline(text: &str, st: Inl, out: &mut Vec<Span>, depth: usize) {
    let chars: Vec<char> = text.chars().collect();
    let n = chars.len();
    let mut i = 0;
    let mut buf = String::new();
    let flush = |buf: &mut String, out: &mut Vec<Span>, st: Inl| {
        if !buf.is_empty() {
            out.push(Span { text: std::mem::take(buf), st, code: false });
        }
    };
    while i < n {
        let c = chars[i];
        // Inline code
        if c == '`' {
            if let Some(end) = (i + 1..n).find(|&j| chars[j] == '`') {
                if end > i + 1 {
                    flush(&mut buf, out, st);
                    let code: String = chars[i + 1..end].iter().collect();
                    out.push(Span { text: code, st, code: true });
                    i = end + 1;
                    continue;
                }
            }
        }
        // Bold
        if c == '*' && i + 1 < n && chars[i + 1] == '*' && depth < 8 {
            if let Some(end) = (i + 2..n.saturating_sub(1)).find(|&j| chars[j] == '*' && chars[j + 1] == '*') {
                if end > i + 2 {
                    flush(&mut buf, out, st);
                    let inner: String = chars[i + 2..end].iter().collect();
                    scan_inline(&inner, Inl { bold: true, ..st }, out, depth + 1);
                    i = end + 2;
                    continue;
                }
            }
        }
        // Italic
        if c == '*' && !(i + 1 < n && chars[i + 1] == '*') && depth < 8 && i + 1 < n && chars[i + 1] != ' ' {
            if let Some(end) = (i + 2..n).find(|&j| chars[j] == '*' && !(j + 1 < n && chars[j + 1] == '*')) {
                if end > i + 1 && chars[end - 1] != ' ' {
                    flush(&mut buf, out, st);
                    let inner: String = chars[i + 1..end].iter().collect();
                    scan_inline(&inner, Inl { italic: true, ..st }, out, depth + 1);
                    i = end + 1;
                    continue;
                }
            }
        }
        // Strikethrough
        if c == '~' && i + 1 < n && chars[i + 1] == '~' && depth < 8 {
            if let Some(end) = (i + 2..n.saturating_sub(1)).find(|&j| chars[j] == '~' && chars[j + 1] == '~') {
                if end > i + 2 {
                    flush(&mut buf, out, st);
                    let inner: String = chars[i + 2..end].iter().collect();
                    scan_inline(&inner, Inl { strike: true, ..st }, out, depth + 1);
                    i = end + 2;
                    continue;
                }
            }
        }
        // Link [label](url) -> show label in link color
        if c == '[' && depth < 8 {
            if let Some(close) = (i + 1..n).find(|&j| chars[j] == ']') {
                if close + 1 < n && chars[close + 1] == '(' {
                    if let Some(paren) = (close + 2..n).find(|&j| chars[j] == ')') {
                        if close > i + 1 {
                            flush(&mut buf, out, st);
                            let label: String = chars[i + 1..close].iter().collect();
                            scan_inline(&label, Inl { link: true, ..st }, out, depth + 1);
                            i = paren + 1;
                            continue;
                        }
                    }
                }
            }
        }
        buf.push(c);
        i += 1;
    }
    flush(&mut buf, out, st);
}

#[derive(Debug, Clone, Copy, Default)]
struct Inl {
    bold: bool,
    italic: bool,
    strike: bool,
    link: bool,
}

#[derive(Debug, Clone)]
struct Span {
    text: String,
    st: Inl,
    code: bool,
}

pub fn parse_blocks(text: &str) -> Vec<MdBlock> {
    let normalized = text.replace("\r\n", "\n");
    let lines: Vec<&str> = normalized.lines().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        let t = line.trim();
        if t.is_empty() {
            i += 1;
            continue;
        }
        // Fenced code
        if let Some(rest) = t.strip_prefix("```") {
            let lang = rest.trim().to_string();
            let mut code_lines = Vec::new();
            i += 1;
            while i < lines.len() && !lines[i].trim().starts_with("```") {
                code_lines.push(lines[i]);
                i += 1;
            }
            if i < lines.len() {
                i += 1;
            }
            out.push(MdBlock::Code { lang, code: code_lines.join("\n") });
            continue;
        }
        // Heading
        if t.starts_with('#') {
            let level = t.chars().take_while(|c| *c == '#').count();
            if (1..=4).contains(&level) && t.chars().nth(level) == Some(' ') {
                out.push(MdBlock::Heading(level as u8, t[level + 1..].trim().to_string()));
                i += 1;
                continue;
            }
        }
        // Rule
        if is_rule(t) {
            out.push(MdBlock::Rule);
            i += 1;
            continue;
        }
        // Table
        if t.starts_with('|') && i + 1 < lines.len() && is_sep_row(lines[i + 1]) {
            let head = split_row(t);
            let mut rows = Vec::new();
            i += 2;
            while i < lines.len() && lines[i].trim().starts_with('|') {
                rows.push(split_row(lines[i]));
                i += 1;
            }
            out.push(MdBlock::Table { head, rows });
            continue;
        }
        // Quote
        if t.starts_with("> ") || t == ">" {
            let mut q = Vec::new();
            while i < lines.len() {
                let lt = lines[i].trim();
                if let Some(r) = lt.strip_prefix("> ") {
                    q.push(r.to_string());
                } else if lt == ">" {
                    q.push(String::new());
                } else if !lt.is_empty() && !q.is_empty() && !lt.starts_with('#') && !lt.starts_with("```") {
                    q.push(lt.to_string());
                } else {
                    break;
                }
                i += 1;
            }
            out.push(MdBlock::Quote(q.join("\n")));
            continue;
        }
        // List
        let bullet = |s: &str| -> Option<(bool, Option<bool>, usize, String)> {
            let ind = s.len() - s.trim_start().len();
            let r = s.trim_start();
            if let Some(rest) = r.strip_prefix("- ").or_else(|| r.strip_prefix("* ")).or_else(|| r.strip_prefix("+ ")) {
                if let Some(task) = rest.strip_prefix("[ ] ") {
                    return Some((false, Some(false), ind, task.to_string()));
                }
                if let Some(task) = rest.strip_prefix("[x] ").or_else(|| rest.strip_prefix("[X] ")) {
                    return Some((false, Some(true), ind, task.to_string()));
                }
                return Some((false, None, ind, rest.to_string()));
            }
            let digits = r.chars().take_while(|c| c.is_ascii_digit()).count();
            if digits > 0 && r[digits..].starts_with(". ") {
                if let Ok(n) = r[..digits].parse::<usize>() {
                    return Some((true, None, ind, r[digits + 2..].to_string()));
                }
            }
            None
        };
        if let Some((ordered, checked, base_ind, first)) = bullet(line) {
            let start = if ordered {
                let r = line.trim_start();
                r.chars().take_while(|c| c.is_ascii_digit()).collect::<String>().parse::<usize>().unwrap_or(1)
            } else {
                1
            };
            let mut items: Vec<ListItem> = Vec::new();
            let mut cur_ordered = ordered;
            while i < lines.len() {
                let l = lines[i];
                if l.trim().is_empty() {
                    // A blank line ends the list unless the next line is another item.
                    if i + 1 < lines.len() && bullet(lines[i + 1]).is_some() && bullet(lines[i + 1]).unwrap().2 == base_ind {
                        i += 1;
                        continue;
                    }
                    break;
                }
                if let Some((ord2, chk2, ind2, text2)) = bullet(l) {
                    if ind2 <= base_ind + 1 {
                        if ind2 <= base_ind && ord2 != cur_ordered {
                            cur_ordered = ord2;
                        }
                        items.push(ListItem { text: text2, children: Vec::new(), checked: chk2 });
                        i += 1;
                        continue;
                    }
                    if let Some(last) = items.last_mut() {
                        last.children.push(text2);
                        i += 1;
                        continue;
                    }
                }
                // Continuation line for the current item.
                if let Some(last) = items.last_mut() {
                    if !is_rule(l.trim()) && !l.trim_start().starts_with("```") && !l.trim_start().starts_with('>') {
                        last.text.push('\n');
                        last.text.push_str(l.trim());
                        i += 1;
                        continue;
                    }
                }
                break;
            }
            out.push(MdBlock::List { ordered: cur_ordered, start, items });
            continue;
        }
        // Paragraph: collect until a blank line or a block starter.
        let mut para = vec![t.to_string()];
        i += 1;
        while i < lines.len() {
            let lt = lines[i].trim();
            if lt.is_empty()
                || lt.starts_with("```")
                || lt.starts_with('#')
                || lt.starts_with("> ")
                || is_rule(lt)
                || bullet(lines[i]).is_some()
                || (lt.starts_with('|') && i + 1 < lines.len() && is_sep_row(lines[i + 1]))
            {
                break;
            }
            para.push(lt.to_string());
            i += 1;
        }
        out.push(MdBlock::Paragraph(para.join("\n")));
    }
    out
}

// ---------------------------------------------------------------------------
// Inline layout
// ---------------------------------------------------------------------------

pub fn inline_color(th: &Theme) -> Color32 {
    th.pal.text_primary
}

/// Build a wrapped layout job with inline markdown styling.
pub fn inline_job(th: &Theme, text: &str, size: f32, color: Color32, width: f32, leading: f32, base_bold: bool) -> LayoutJob {
    let mut job = LayoutJob::default();
    job.wrap.max_width = width.max(40.0);
    let mut spans = Vec::new();
    scan_inline(text, Inl { bold: base_bold, ..Default::default() }, &mut spans, 0);
    let lh = Some(size * leading);
    for sp in spans {
        let (fid, col, mut bg, underline, strike) = if sp.code {
            let c = mix(color, th.pal.text_primary, 0.6);
            (mono(size * 0.88), c, Some(th.pal.bg_inline_code), false, sp.st.strike)
        } else if sp.st.link {
            (font(if sp.st.bold { Weight::SemiBold } else { Weight::Regular }, size), th.pal.text_link, None, true, sp.st.strike)
        } else if sp.st.italic {
            (italic(size), color, None, false, sp.st.strike)
        } else {
            let w = if sp.st.bold { Weight::SemiBold } else { Weight::Regular };
            (font(w, size), color, None, false, sp.st.strike)
        };
        if sp.code && !bg.unwrap().eq(&Color32::TRANSPARENT) {
            // keep
        } else {
            bg = None;
        }
        let mut fmt = TextFormat {
            font_id: fid,
            color: col,
            background: bg.unwrap_or(Color32::TRANSPARENT),
            underline: if underline { Stroke::new(1.0, th.pal.text_link) } else { Stroke::NONE },
            strikethrough: if strike { Stroke::new(1.0, col) } else { Stroke::NONE },
            line_height: lh,
            ..Default::default()
        };
        if bg.is_none() {
            fmt.background = Color32::TRANSPARENT;
        }
        if sp.code {
            job.append("\u{2009}", 0.0, fmt.clone());
            job.append(&sp.text, 0.0, fmt.clone());
            job.append("\u{2009}", 0.0, fmt);
        } else {
            job.append(&sp.text, 0.0, fmt);
        }
    }
    job
}

/// Lay out a single paragraph of inline markdown at `width`.
pub fn inline_galley(ui: &Ui, th: &Theme, text: &str, size: f32, color: Color32, width: f32, leading: f32, bold: bool) -> Arc<egui::Galley> {
    ui.painter().layout_job(inline_job(th, text, size, color, width, leading, bold))
}

/// Plain wrapped text job (no markdown).
pub fn plain_job(text: &str, fid: FontId, color: Color32, width: f32, leading: f32, size: f32) -> LayoutJob {
    let mut job = LayoutJob::default();
    job.wrap.max_width = width.max(20.0);
    job.append(text, 0.0, TextFormat { font_id: fid, color, line_height: Some(size * leading), ..Default::default() });
    job
}

// ---------------------------------------------------------------------------
// Syntax highlighting
// ---------------------------------------------------------------------------

const KEYWORDS: &[&str] = &[
    "fn", "let", "mut", "pub", "const", "static", "if", "else", "for", "while", "loop", "return", "match", "struct", "enum", "impl", "trait", "use", "mod", "in", "as", "await",
    "async", "break", "continue", "type", "where", "true", "false", "null", "nil", "None", "Some", "Ok", "Err", "function", "import", "from", "export", "default", "class", "extends",
    "new", "this", "var", "def", "elif", "try", "except", "finally", "with", "lambda", "pass", "raise", "and", "or", "not", "is", "self", "super", "interface", "extends", "switch", "case",
    "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "DELETE", "JOIN", "ON", "AND", "OR", "NOT", "NULL", "CREATE", "TABLE", "ORDER", "BY", "LIMIT",
];

fn is_ident_start(c: char) -> bool {
    c.is_alphabetic() || c == '_' || c == '$'
}
fn is_ident(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '$'
}

/// Highlighted, non-wrapping code job (hard line breaks, tab-free).
pub fn code_job(th: &Theme, code: &str, size: f32, line_h: f32) -> LayoutJob {
    let mut job = LayoutJob::default();
    job.wrap.max_width = f32::INFINITY;
    let pal = &th.pal;
    for (li, line) in code.split('\n').enumerate() {
        let chars: Vec<char> = line.chars().collect();
        let n = chars.len();
        let mut i = 0;
        let mk = |text: &str, color: Color32| TextFormat { font_id: mono(size), color, line_height: Some(line_h), ..Default::default() };
        while i < n {
            let c = chars[i];
            let rest: String = chars[i..].iter().take(2).collect();
            // Line comment
            if rest == "//" || (c == '#' && !rest.starts_with("#[")) || rest == "--" {
                let s: String = chars[i..].iter().collect();
                job.append(&s, 0.0, mk(&s, pal.syn_comment));
                i = n;
                continue;
            }
            // Strings
            if c == '"' || c == '\'' || c == '`' {
                let q = c;
                let mut j = i + 1;
                while j < n {
                    if chars[j] == '\\' {
                        j += 2;
                        continue;
                    }
                    if chars[j] == q {
                        j += 1;
                        break;
                    }
                    j += 1;
                }
                let j = j.min(n);
                let s: String = chars[i..j].iter().collect();
                job.append(&s, 0.0, mk(&s, pal.syn_string));
                i = j;
                continue;
            }
            // Numbers
            if c.is_ascii_digit() {
                let mut j = i + 1;
                while j < n && (chars[j].is_ascii_alphanumeric() || chars[j] == '.' || chars[j] == '_') {
                    j += 1;
                }
                let s: String = chars[i..j].iter().collect();
                job.append(&s, 0.0, mk(&s, pal.syn_number));
                i = j;
                continue;
            }
            // Identifiers
            if is_ident_start(c) {
                let mut j = i + 1;
                while j < n && is_ident(chars[j]) {
                    j += 1;
                }
                let word: String = chars[i..j].iter().collect();
                let mut k = j;
                while k < n && chars[k] == ' ' {
                    k += 1;
                }
                let color = if KEYWORDS.contains(&word.as_str()) {
                    pal.syn_keyword
                } else if k < n && chars[k] == '(' {
                    pal.syn_function
                } else if c.is_uppercase() {
                    pal.syn_type
                } else {
                    pal.syn_text
                };
                job.append(&word, 0.0, mk(&word, color));
                i = j;
                continue;
            }
            // Punctuation run
            if "{}()[];:,.=+-*/<>!&|?".contains(c) {
                let s = c.to_string();
                job.append(&s, 0.0, mk(&s, pal.syn_punct));
                i += 1;
                continue;
            }
            // Whitespace / other
            let mut j = i + 1;
            while j < n
                && !is_ident_start(chars[j])
                && !chars[j].is_ascii_digit()
                && !"\"'`{}()[];:,.=+-*/<>!&|?".contains(chars[j])
            {
                j += 1;
            }
            let s: String = chars[i..j].iter().collect();
            job.append(&s, 0.0, mk(&s, pal.syn_text));
            i = j;
        }
        if li + 1 < code.split('\n').count() {
            job.append("\n", 0.0, mk("\n", pal.syn_text));
        }
    }
    job
}

// ---------------------------------------------------------------------------
// Code block with header + copy
// ---------------------------------------------------------------------------

/// Draw a code card. Returns its total height. The caller allocates nothing;
/// this function allocates inside the current vertical layout.
pub fn draw_code_block(ui: &mut Ui, th: &Theme, code: &str, lang: &str, width: f32, id_salt: &str, acts: &mut Vec<Action>, max_body_h: Option<f32>) -> f32 {
    let pal = &th.pal;
    let header_h = 34.0;
    let pad = 14.0;
    let size = 12.5;
    let line_h = 19.5;
    let code_trim = code.trim_end_matches('\n');
    let mut job = code_job(th, code_trim, size, line_h);
    if width < 520.0 {
        // Narrow panes: wrap long lines instead of clipping them at the edge.
        job.wrap.max_width = (width - pad * 2.0).max(80.0);
        job.wrap.break_anywhere = true;
    }
    let galley = ui.painter().layout_job(job);
    let mut body_h = galley.size().y + pad * 2.0;
    let mut clipped = false;
    if let Some(mx) = max_body_h {
        if body_h > mx {
            body_h = mx;
            clipped = true;
        }
    }
    let total = header_h + body_h;
    let (rect, _) = ui.allocate_exact_size(Vec2::new(width, total), Sense::hover());
    let p = ui.painter().clone();
    // Body then header so the split corners meet cleanly.
    let body_rect = Rect::from_min_size(Pos2::new(rect.left(), rect.top() + header_h), Vec2::new(width, body_h));
    p.rect_filled(body_rect, CornerRadius { nw: 0, ne: 0, sw: 10, se: 10 }, pal.bg_code);
    let head_rect = Rect::from_min_size(rect.min, Vec2::new(width, header_h));
    p.rect_filled(head_rect, CornerRadius { nw: 10, ne: 10, sw: 0, se: 0 }, pal.bg_code_header);
    p.line_segment([Pos2::new(rect.left(), rect.top() + header_h), Pos2::new(rect.right(), rect.top() + header_h)], Stroke::new(1.0, alpha(Color32::WHITE, 0.06)));

    // Header: label + copy.
    let label = if lang.trim().is_empty() { "text" } else { lang.trim() };
    let label_color = Color32::from_rgb(0xC3, 0xCB, 0xD9);
    p.label_at(Pos2::new(rect.left() + 14.0, head_rect.center().y), egui::Align2::LEFT_CENTER, &label.to_lowercase(), mono(11.5), label_color);

    let copy_id = ui.id().with(("codecopy", id_salt));
    let now = ui.input(|i| i.time);
    let copied_at = ui.data(|d| d.get_temp::<f64>(copy_id.with("at")));
    let copied = copied_at.map(|t| now - t < 1.6).unwrap_or(false);
    if copied {
        ui.ctx().request_repaint_after(std::time::Duration::from_millis(250));
    }
    let label_w = ui.painter().measure("Copied", font(Weight::Medium, 11.5)).x;
    let btn_w = 28.0 + if copied { label_w + 6.0 } else { 0.0 };
    let copy_rect = Rect::from_min_size(Pos2::new(rect.right() - 8.0 - btn_w, head_rect.top() + 4.0), Vec2::new(btn_w, header_h - 8.0));
    let resp = ui.interact(copy_rect, copy_id, Sense::click());
    let hv = ui.ctx().animate_bool_with_time(copy_id.with("h"), resp.hovered(), 0.12);
    p.rect_filled(copy_rect, 7.0, alpha(Color32::WHITE, 0.09 * hv));
    let fg = mix(label_color, Color32::WHITE, hv);
    if copied {
        let g = Color32::from_rgb(0x8F, 0xD1, 0x9F);
        crate::icons::paint_at(ui, Icon::Check, Pos2::new(copy_rect.left() + 14.0, copy_rect.center().y), 14.0, g);
        p.label_at(Pos2::new(copy_rect.left() + 26.0, copy_rect.center().y), egui::Align2::LEFT_CENTER, "Copied", font(Weight::Medium, 11.5), g);
    } else {
        crate::icons::paint_at(ui, Icon::Copy, Pos2::new(copy_rect.right() - 14.0, copy_rect.center().y), 14.0, fg);
    }
    if resp.clicked() {
        acts.push(Action::CopyText(code_trim.to_string(), "Code".into()));
        ui.data_mut(|d| d.insert_temp(copy_id.with("at"), now));
    }
    if resp.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }

    // Code body (clipped to its rounded card).
    let clip = body_rect.shrink2(Vec2::new(0.0, 0.0));
    let cp = p.with_clip_rect(clip.intersect(Rect::from_min_max(Pos2::new(body_rect.left() + 1.0, body_rect.top()), Pos2::new(body_rect.right() - 1.0, body_rect.bottom()))));
    cp.galley(Pos2::new(body_rect.left() + pad, body_rect.top() + pad), galley.clone(), pal.syn_text);
    if clipped {
        let fade_h = 22.0;
        let clear = alpha(pal.bg_code, 0.0);
        crate::widgets::fade_rect(&cp, Rect::from_min_max(Pos2::new(body_rect.left(), body_rect.bottom() - fade_h), Pos2::new(body_rect.left() + pad, body_rect.bottom())), clear, pal.bg_code);
        let _ = clear;
    }
    total
}

// ---------------------------------------------------------------------------
// Block drawing
// ---------------------------------------------------------------------------

/// Draw parsed markdown blocks into the current vertical layout.
/// Returns total height consumed.
pub fn draw_blocks(ui: &mut Ui, th: &Theme, blocks: &[MdBlock], width: f32, size: f32, color: Color32, leading: f32, id_salt: &str, acts: &mut Vec<Action>) -> f32 {
    let pal = &th.pal;
    let scale = size / BODY;
    let mut y = 0.0f32;
    let para_gap = 12.0 * scale;
    let p = ui.painter().clone();

    for (bi, block) in blocks.iter().enumerate() {
        match block {
            MdBlock::Paragraph(text) => {
                let g = ui.painter().layout_job(inline_job(th, text, size, color, width, leading, false));
                let h = g.size().y;
                let (rect, _) = ui.allocate_exact_size(Vec2::new(width, h), Sense::hover());
                p.galley(rect.min, g, color);
                ui.add_space(para_gap);
                y += h + para_gap;
            }
            MdBlock::Heading(level, text) => {
                let hs = match level {
                    1 => size + 9.0,
                    2 => size + 5.0,
                    3 => size + 2.0,
                    _ => size + 0.5,
                };
                let g = ui.painter().layout_job(inline_job(th, text, hs, pal.text_primary, width, 1.32, true));
                let before = if bi == 0 { 0.0 } else { 6.0 * scale };
                ui.add_space(before);
                let h = g.size().y;
                let (rect, _) = ui.allocate_exact_size(Vec2::new(width, h), Sense::hover());
                p.galley(rect.min, g, pal.text_primary);
                ui.add_space(8.0 * scale);
                y += before + h + 8.0 * scale;
            }
            MdBlock::Code { lang, code } => {
                let h = draw_code_block(ui, th, code, lang, width, &format!("{id_salt}-c{bi}"), acts, None);
                ui.add_space(para_gap);
                y += h + para_gap;
            }
            MdBlock::List { ordered, start, items } => {
                let indent = 24.0;
                for (ii, item) in items.iter().enumerate() {
                    let marker_w = 20.0;
                    let text_w = width - marker_w;
                    let g = ui.painter().layout_job(inline_job(th, &item.text, size, color, text_w, leading, false));
                    let row_h = g.size().y.max(22.0);
                    let (rect, _) = ui.allocate_exact_size(Vec2::new(width, row_h), Sense::hover());
                    let cx = rect.left() + 9.0;
                    let cy = rect.top() + size * leading * 0.5 + 0.5;
                    if let Some(done) = item.checked {
                        let box_r = Rect::from_center_size(Pos2::new(cx, cy), Vec2::splat(14.0));
                        if done {
                            p.rect_filled(box_r, 4.0, pal.brand);
                            crate::icons::paint_at(ui, Icon::Check, box_r.center(), 11.0, Color32::WHITE);
                        } else {
                            p.rect_filled(box_r, 4.0, pal.bg_card);
                            p.rect_stroke(box_r.shrink(0.5), CornerRadius::same(4), Stroke::new(1.0, pal.border_strong), StrokeKind::Inside);
                        }
                    } else if *ordered {
                        p.label_at(Pos2::new(cx, cy), egui::Align2::CENTER_CENTER, &format!("{}.", start + ii), font(Weight::Medium, size * 0.93), pal.text_secondary);
                    } else {
                        p.circle_filled(Pos2::new(cx, cy), 2.2, pal.text_muted);
                    }
                    p.galley(Pos2::new(rect.left() + marker_w, rect.top()), g, color);
                    ui.add_space(5.0 * scale);
                    y += row_h + 5.0 * scale;
                    for child in &item.children {
                        let cg = ui.painter().layout_job(inline_job(th, child, size, color, width - marker_w - indent, leading, false));
                        let ch = cg.size().y.max(20.0);
                        let (crect, _) = ui.allocate_exact_size(Vec2::new(width, ch), Sense::hover());
                        p.circle_stroke(Pos2::new(crect.left() + marker_w + 5.0, crect.top() + size * leading * 0.5 + 0.5), 2.0, Stroke::new(1.2, pal.text_muted));
                        p.galley(Pos2::new(crect.left() + marker_w + indent, crect.top()), cg, color);
                        ui.add_space(4.0 * scale);
                        y += ch + 4.0 * scale;
                    }
                }
                ui.add_space(para_gap - 4.0 * scale);
                y += para_gap - 4.0 * scale;
            }
            MdBlock::Quote(text) => {
                let g = ui.painter().layout_job(inline_job(th, text, size, pal.text_secondary, width - 18.0, leading, false));
                let h = g.size().y;
                let (rect, _) = ui.allocate_exact_size(Vec2::new(width, h), Sense::hover());
                p.rect_filled(Rect::from_min_size(rect.min + Vec2::new(1.0, 2.0), Vec2::new(2.5, h - 4.0)), 2.0, pal.border_strong);
                p.galley(Pos2::new(rect.left() + 16.0, rect.top()), g, pal.text_secondary);
                ui.add_space(para_gap);
                y += h + para_gap;
            }
            MdBlock::Rule => {
                let (rect, _) = ui.allocate_exact_size(Vec2::new(width, 18.0), Sense::hover());
                p.line_segment([Pos2::new(rect.left(), rect.center().y), Pos2::new(rect.right(), rect.center().y)], Stroke::new(1.0, pal.divider));
                y += 18.0;
            }
            MdBlock::Table { head, rows } => {
                let cols = head.len().max(1);
                let pad_x = 12.0;
                let pad_y = 8.0;
                let cell_size = 13.0;
                let col_w = width / cols as f32;
                let mut yy = 0.0f32;
                // Header
                let mut head_h = 0.0f32;
                let head_galleys: Vec<_> = head.iter().map(|c| ui.painter().layout_job(inline_job(th, c, cell_size, pal.text_primary, col_w - pad_x * 2.0, 1.4, true))).collect();
                for g in &head_galleys {
                    head_h = head_h.max(g.size().y);
                }
                head_h += pad_y * 2.0;
                // Rows
                let mut row_galleys = Vec::new();
                let mut row_hs = Vec::new();
                for row in rows {
                    let mut cells = Vec::new();
                    let mut rh = 0.0f32;
                    for ci in 0..cols {
                        let txt = row.get(ci).map(|s| s.as_str()).unwrap_or("");
                        let g = ui.painter().layout_job(inline_job(th, txt, cell_size, color, col_w - pad_x * 2.0, 1.45, false));
                        rh = rh.max(g.size().y);
                        cells.push(g);
                    }
                    row_hs.push(rh + pad_y * 2.0);
                    row_galleys.push(cells);
                }
                let total_h = head_h + row_hs.iter().sum::<f32>();
                let (rect, _) = ui.allocate_exact_size(Vec2::new(width, total_h), Sense::hover());
                let r = CornerRadius::same(10);
                p.rect_filled(rect, r, pal.bg_card);
                // header fill with top corners
                p.rect_filled(Rect::from_min_size(rect.min, Vec2::new(width, head_h)), CornerRadius { nw: 10, ne: 10, sw: 0, se: 0 }, pal.bg_table_head);
                for (ci, g) in head_galleys.iter().enumerate() {
                    let x = rect.left() + col_w * ci as f32 + pad_x;
                    let ty = rect.top() + pad_y + (head_h - pad_y * 2.0 - g.size().y) * 0.5;
                    p.galley(Pos2::new(x, ty), g.clone(), pal.text_primary);
                }
                let mut cy = rect.top() + head_h;
                for (ri, cells) in row_galleys.iter().enumerate() {
                    let rh = row_hs[ri];
                    if ri % 2 == 1 {
                        p.rect_filled(Rect::from_min_size(Pos2::new(rect.left(), cy), Vec2::new(width, rh)), 0.0, alpha(pal.bg_table_head, 0.55));
                    }
                    for (ci, g) in cells.iter().enumerate() {
                        p.galley(Pos2::new(rect.left() + col_w * ci as f32 + pad_x, cy + pad_y), g.clone(), color);
                    }
                    cy += rh;
                }
                // Grid lines
                let mut ly = rect.top() + head_h;
                for rh in &row_hs {
                    p.line_segment([Pos2::new(rect.left(), ly), Pos2::new(rect.right(), ly)], Stroke::new(1.0, pal.divider));
                    ly += *rh;
                }
                for ci in 1..cols {
                    let lx = rect.left() + col_w * ci as f32;
                    p.line_segment([Pos2::new(lx, rect.top()), Pos2::new(lx, rect.bottom())], Stroke::new(1.0, pal.border_faint));
                }
                p.hairline(rect, 10, pal.border);
                ui.add_space(para_gap);
                y += total_h + para_gap;
            }
        }
    }
    // Remove the trailing gap by trimming not possible in immediate mode; callers accept it.
    y
}

/// Draw markdown that fits snugly (used for artifact previews).
pub fn markdown_height_hint(blocks: &[MdBlock]) -> usize {
    blocks.len()
}

// ---------------------------------------------------------------------------
// Diff viewer
// ---------------------------------------------------------------------------

/// Draw unified diff rows in a rounded card. Returns the card height.
pub fn draw_diff(ui: &mut Ui, th: &Theme, lines: &[crate::model::DiffLine], width: f32, id_salt: &str) -> f32 {
    use crate::model::DiffKind;
    let pal = &th.pal;
    let narrow = width < 470.0;
    let row_h = 21.0;
    let size = if narrow { 11.5 } else { 12.0 };
    let gutter = 36.0;
    let pad_l = 8.0;
    let tx_off = gutter * 2.0 + pad_l + 18.0;
    let wrap_w = (width - tx_off - 8.0).max(80.0);
    let row_fg = |kind: DiffKind| match kind {
        DiffKind::Add => pal.diff_add_text,
        DiffKind::Del => pal.diff_del_text,
        DiffKind::Hunk => pal.text_secondary,
        DiffKind::Ctx => pal.diff_ctx_text,
    };
    struct DiffRow {
        g: Option<Arc<egui::Galley>>,
        h: f32,
    }
    let mut rows: Vec<DiffRow> = Vec::with_capacity(lines.len());
    for line in lines {
        if narrow && line.kind != DiffKind::Hunk {
            let mut job = egui::text::LayoutJob::simple(line.text.clone(), mono(size), row_fg(line.kind), wrap_w);
            job.wrap.break_anywhere = true;
            let g = ui.painter().layout_job(job);
            let h = (g.size().y + 4.0).max(row_h);
            rows.push(DiffRow { g: Some(g), h });
        } else {
            rows.push(DiffRow { g: None, h: row_h });
        }
    }
    let total: f32 = rows.iter().map(|r| r.h).sum();
    let (rect, _) = ui.allocate_exact_size(Vec2::new(width, total), Sense::hover());
    let p = ui.painter().with_clip_rect(rect);
    let _ = id_salt;
    let n = lines.len();
    let mut y = rect.top();
    for (i, line) in lines.iter().enumerate() {
        let rh = rows[i].h;
        let y0 = y;
        let row = Rect::from_min_size(Pos2::new(rect.left(), y0), Vec2::new(width, rh));
        let is_first = i == 0;
        let is_last = i + 1 == n;
        let corners = CornerRadius { nw: if is_first { 10 } else { 0 }, ne: if is_first { 10 } else { 0 }, sw: if is_last { 10 } else { 0 }, se: if is_last { 10 } else { 0 } };
        let (bg, num_bg, fg, sign, sign_color) = match line.kind {
            DiffKind::Add => (Some(pal.diff_add_bg), Some(pal.diff_add_num_bg), pal.diff_add_text, "+", pal.success),
            DiffKind::Del => (Some(pal.diff_del_bg), Some(pal.diff_del_num_bg), pal.diff_del_text, "−", pal.danger),
            DiffKind::Hunk => (Some(pal.bg_table_head), None, pal.text_secondary, "", pal.text_secondary),
            DiffKind::Ctx => (None, None, pal.diff_ctx_text, "", pal.text_muted),
        };
        if let Some(b) = bg {
            p.rect_filled(row, corners, b);
        }
        if let Some(nb) = num_bg {
            let old_r = Rect::from_min_size(Pos2::new(rect.left(), y0), Vec2::new(gutter, rh));
            let new_r = Rect::from_min_size(Pos2::new(rect.left() + gutter, y0), Vec2::new(gutter, rh));
            p.rect_filled(old_r, corners, nb);
            p.rect_filled(new_r, corners, nb);
        }
        let faded = alpha(fg, 0.72);
        let num_font = mono(size - 0.5);
        let cy = y0 + row_h * 0.5;
        if line.kind != DiffKind::Hunk {
            if let Some(o) = line.old_no {
                p.label_at(Pos2::new(rect.left() + gutter - 8.0, cy), egui::Align2::RIGHT_CENTER, &o.to_string(), num_font.clone(), faded);
            }
            if let Some(nn) = line.new_no {
                p.label_at(Pos2::new(rect.left() + gutter * 2.0 - 8.0, cy), egui::Align2::RIGHT_CENTER, &nn.to_string(), num_font.clone(), faded);
            }
        }
        if !sign.is_empty() {
            p.label_at(Pos2::new(rect.left() + gutter * 2.0 + pad_l + 4.0, cy), egui::Align2::CENTER_CENTER, sign, mono(size), sign_color);
        }
        let tx = rect.left() + tx_off;
        let clip = row.intersect(rect);
        if let Some(g) = &rows[i].g {
            p.with_clip_rect(clip).galley(Pos2::new(tx, y0 + 3.0), g.clone(), fg);
        } else {
            p.with_clip_rect(clip).label_at(Pos2::new(tx, cy), egui::Align2::LEFT_CENTER, &line.text, mono(size), fg);
        }
        y += rh;
    }
    p.hairline(rect, 10, pal.border);
    total
}

/// Small helper: render plain wrapped text as a galley and return it.
pub fn wrap_plain(ui: &Ui, text: &str, fid: FontId, color: Color32, width: f32, leading: f32, size: f32) -> Arc<egui::Galley> {
    ui.painter().layout_job(plain_job(text, fid, color, width, leading, size))
}
