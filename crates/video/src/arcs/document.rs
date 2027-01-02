use std::{fmt::Write as _, ops::Range, sync::LazyLock};

use linkify::{LinkFinder, LinkKind};
use pulldown_cmark::{CodeBlockKind, Event, HeadingLevel, Options, Parser, Tag, TagEnd};
use regex::Regex;
use serde_json::{Value, json};
use serde_yaml_ng::Value as Yaml;
use storybench_core::{Result, error};

use crate::check;

use super::string_len;

const SECTIONS: [&str; 5] = ["TLDR Summary", "Open", "Beats", "Close", "Why this arc"];
const SLUGS: [&str; 5] = ["tldr-summary", "open", "beats", "close", "why-this-arc"];
const MAX_LENGTH: usize = 6000;
const INVISIBLE: &str = "Arc Markdown cannot contain invisible control characters.";
const HEADINGS: &str = "Use one title followed by the five named level-two headings.";
const ORDER: &str =
    "Use these five sections in order: TLDR Summary, Open, Beats, Close, Why this arc.";

pub const ARC_TEMPLATE: &str = "# Arc title

## TLDR Summary

One short paragraph about the proposed story.

## Open

Describe the opening.

## Beats

1. First beat.
2. Next beat.

## Close

Describe the ending.

## Why this arc

Explain what makes this cut work.";

static ATTRIBUTE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\{\s*(?:[:.#]|[A-Za-z][A-Za-z0-9_-]*\s*=)[^}\n]*\}").unwrap());
static VIDEO: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^\S+\.(?:mp4|webm|ogg|ogv|mov|m4v)(?:[?#]\S*)?$").unwrap());
static VISIBLE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[^\s\p{Cf}\p{M}]|\x85").unwrap());
static FRONTMATTER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\A---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|\z)").unwrap());
static TASK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\[[ xX]\]\s").unwrap());
static QUOTE_CLASS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\[!class[1-4]\]").unwrap());
static BLANK_HEAD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\A(?:[ \t]*\n)+").unwrap());
static BLANK_TAIL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?:\n[ \t]*)+\z").unwrap());
static RELATIVE_LINK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r#"(?i)(?:^|[\s\p{Ps}\p{Pi}'"<])//"#,
        r"(?:[\w.%+:-]+@)?(?:localhost|(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]+)",
        r"(?:[\s:/?#),;!\]>]|$)",
    ))
    .unwrap()
});
static LINK_FINDER: LazyLock<LinkFinder> = LazyLock::new(|| {
    let mut finder = LinkFinder::new();
    finder.url_must_have_scheme(false);
    finder
});

// Markdown-it recognizes its default generic suffixes and assigned two-letter
// suffixes for fuzzy links. Recognize the same suffixes for ordinary prose and
// leave filename extensions such as .mov and .mp4 available as text.
static LINK_SUFFIX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
    r"(?i)^(?:biz|com|edu|gov|net|org|pro|web|xxx|aero|asia|coop|info|museum|name|shop|рф|xn--[a-z0-9-]+|",
    r"a[cdefgilmnoqrstuwxz]|b[abdefghijmnorstvwyz]|c[acdfghiklmnoruvwxyz]|d[ejkmoz]|e[cegrstu]|f[ijkmor]|",
    r"g[abdefghilmnpqrstuwy]|h[kmnrtu]|i[delmnoqrst]|j[emop]|k[eghimnprwyz]|l[abcikrstuvy]|",
    r"m[acdeghklmnopqrstuvwxyz]|n[acefgilopruz]|om|p[aefghklmnrstwy]|qa|r[eosuw]|",
    r"s[abcdeghijklmnortuvxyz]|t[cdfghjklmnortvwz]|u[agksyz]|v[aceginu]|w[fs]|y[et]|z[amw])$",
)).unwrap()
});

fn whitespace(ch: char) -> bool {
    ch != '\u{85}' && ch.is_whitespace() || ch == '\u{feff}'
}

fn invisible(value: &str) -> bool {
    value.chars().any(|c| matches!(c,
        '\0'..='\x08' | '\x0b' | '\x0c' | '\x0e'..='\x1f' | '\x7f' | '\u{200b}' | '\u{200e}' | '\u{200f}'
        | '\u{202a}'..='\u{202e}' | '\u{2060}' | '\u{2066}'..='\u{2069}' | '\u{feff}'
    ))
}

fn auto_link(value: &str) -> bool {
    RELATIVE_LINK.is_match(value)
        || LINK_FINDER.links(value).any(|link| {
            let candidate = link.as_str();
            let lower = candidate.to_ascii_lowercase();
            let before = &value[..link.start()];
            if let Some((scheme, _)) = lower.split_once("://") {
                return matches!(scheme, "http" | "https" | "ftp");
            }
            if before.ends_with("://") {
                return false;
            }
            if link.kind() == &LinkKind::Email && before.to_ascii_lowercase().ends_with("mailto:") {
                return true;
            }
            let host = candidate
                .rsplit_once('@')
                .map_or(candidate, |(_, host)| host)
                .split(['/', '?', '#', ':'])
                .next()
                .unwrap_or("");
            host.rsplit_once('.')
                .is_some_and(|(_, suffix)| LINK_SUFFIX.is_match(suffix))
        })
}

type Spanned<'a> = (Event<'a>, Range<usize>);

fn parse(source: &str) -> Result<Vec<Spanned<'_>>> {
    let flags = Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TABLES;
    let parser = Parser::new_ext(source, flags);
    check(
        parser.reference_definitions().iter().next().is_none(),
        "Arc Markdown cannot contain hidden link definitions.",
    )?;
    Ok(parser.into_offset_iter().collect())
}

fn inline(event: &Event<'_>) -> bool {
    matches!(
        event,
        Event::Text(_)
            | Event::Code(_)
            | Event::SoftBreak
            | Event::HardBreak
            | Event::Start(Tag::Emphasis | Tag::Strong | Tag::Strikethrough)
            | Event::End(TagEnd::Emphasis | TagEnd::Strong | TagEnd::Strikethrough)
    )
}

fn validate_inline(source: &str, events: &[Spanned<'_>], level: usize) -> Result<()> {
    let first = &events[0].1;
    let last = &events[events.len() - 1].1;
    let original = source[first.start..last.end].trim_matches(whitespace);
    validate_inline_source(original, level)?;

    let mut text = String::new();
    let mut raw = None::<Range<usize>>;
    let mut depth = level;
    for (event, span) in events {
        if let Event::Text(node) = event {
            text.push_str(node);
            raw = Some(raw.map_or(span.clone(), |prev| prev.start..span.end));
        } else {
            if let Some(raw) = raw.take() {
                validate_text(&text, &source[raw])?;
            }
            text.clear();
        }
        if let Event::Code(code) = event {
            check(!invisible(code), INVISIBLE)?;
        }
        if matches!(event, Event::End(_)) {
            depth -= 1;
        }
        check(depth <= 12, "Arc Markdown has too many nested elements.")?;
        if matches!(event, Event::Start(_)) {
            depth += 1;
        }
    }
    if let Some(raw) = raw {
        validate_text(&text, &source[raw])?;
    }
    Ok(())
}

fn validate_inline_source(source: &str, level: usize) -> Result<()> {
    check(
        !VIDEO.is_match(source),
        "Arc Markdown cannot contain standalone video references.",
    )?;
    check(
        level < 3 || !TASK.is_match(source),
        "Use plain list items in arc sections.",
    )?;
    check(
        level < 2 || !QUOTE_CLASS.is_match(source),
        "Use plain quotes in arc sections.",
    )
}

fn validate_text(text: &str, raw: &str) -> Result<()> {
    check(!invisible(text), INVISIBLE)?;
    check(
        !ATTRIBUTE.is_match(text),
        "Arc Markdown cannot contain custom attributes.",
    )?;
    check(!auto_link(raw), "Arc Markdown cannot contain links.")
}

fn validate(source: &str, events: &[Spanned<'_>]) -> Result<()> {
    let mut depth = 0;
    let mut cursor = 0;
    let mut stack = Vec::new();
    while let Some((event, _)) = events.get(cursor) {
        if inline(event) {
            let start = cursor;
            while events.get(cursor).is_some_and(|(e, _)| inline(e)) {
                cursor += 1;
            }
            // Tight lists suppress the paragraph event but still have one
            // paragraph level in the original document token model.
            let level = depth + usize::from(matches!(stack.last(), Some(TagEnd::Item)));
            validate_inline(source, &events[start..cursor], level)?;
            continue;
        }
        if matches!(event, Event::End(_)) {
            depth -= 1;
            stack.pop();
        }
        check(depth <= 12, "Arc Markdown has too many nested elements.")?;
        match event {
            Event::Html(_) | Event::InlineHtml(_) | Event::Start(Tag::HtmlBlock) => {
                return Err(error(
                    400,
                    "Arc Markdown cannot contain raw HTML or comments.",
                ));
            }
            Event::Start(Tag::Link { .. }) => {
                return Err(error(400, "Arc Markdown cannot contain links."));
            }
            Event::Start(Tag::Image { .. }) => {
                return Err(error(400, "Arc Markdown cannot contain images."));
            }
            Event::Start(Tag::CodeBlock(kind)) => {
                let name = match kind {
                    CodeBlockKind::Fenced(_) => "fence",
                    CodeBlockKind::Indented => "code_block",
                };
                return Err(error(
                    400,
                    format!("Use paragraphs and lists in arc sections. Unsupported block: {name}"),
                ));
            }
            Event::Start(Tag::Table(_)) => {
                return Err(error(
                    400,
                    "Use paragraphs and lists in arc sections. Unsupported block: table_open",
                ));
            }
            Event::Start(
                tag @ (Tag::Heading { .. }
                | Tag::Paragraph
                | Tag::BlockQuote(_)
                | Tag::List(_)
                | Tag::Item),
            ) => {
                depth += 1;
                stack.push(tag.to_end());
            }
            Event::End(_) | Event::Rule => {}
            _ => {
                return Err(error(
                    400,
                    "Use paragraphs and lists in arc sections. Unsupported block.",
                ));
            }
        }
        cursor += 1;
    }
    Ok(())
}

type TitleAndTags = (String, Vec<String>);

fn frontmatter(source: &str) -> Result<(Option<TitleAndTags>, &str)> {
    if !source
        .split_once('\n')
        .is_some_and(|(first, _)| first.trim_end_matches([' ', '\t']) == "---")
    {
        return Ok((None, source));
    }
    let captures = FRONTMATTER
        .captures(source)
        .ok_or_else(|| error(400, "Frontmatter: missing leading --- block"))?;
    let header = &captures[1];
    let data: Yaml = serde_yaml_ng::from_str(header).map_err(|_| {
        error(
            400,
            "Frontmatter: invalid YAML. Use title and a list of tags.",
        )
    })?;
    let title = data["title"]
        .as_str()
        .filter(|s| !s.trim_matches(whitespace).is_empty())
        .ok_or_else(|| error(400, "Frontmatter: title is required and must be a string"))?;
    let tags = data["tags"]
        .as_sequence()
        .filter(|tags| {
            tags.iter().all(|tag| {
                tag.as_str()
                    .is_some_and(|s| !s.trim_matches(whitespace).is_empty())
            })
        })
        .ok_or_else(|| {
            error(
                400,
                "Frontmatter: tags is required and must be an array of strings",
            )
        })?;
    check(
        data.as_mapping().is_some_and(|map| {
            map.keys()
                .all(|k| matches!(k.as_str(), Some("title" | "tags")))
        }),
        "Frontmatter: use only title and tags",
    )?;
    if header.contains('#') {
        // A replaced hash must remain part of the parsed scalar. If re-parsing
        // changes any structure, the source used a YAML comment.
        let mut marker = "\u{e000}".to_owned();
        while header.contains(&marker) {
            marker.push('\u{e000}');
        }
        let literal = serde_yaml_ng::from_str::<Yaml>(&header.replace('#', &marker));
        check(
            literal.is_ok_and(|literal| {
                literal["title"]
                    .as_str()
                    .is_some_and(|s| s == title.replace('#', &marker))
                    && literal["tags"].as_sequence().is_some_and(|rows| {
                        rows.len() == tags.len()
                            && rows.iter().zip(tags).all(|(item, original)| {
                                item.as_str().is_some_and(|s| {
                                    s == original.as_str().unwrap_or("").replace('#', &marker)
                                })
                            })
                    })
                    && literal.as_mapping().is_some_and(|map| map.len() == 2)
            }),
            "Frontmatter: comments are unsupported. Quote values that contain #.",
        )?;
    }
    let title = metadata_text(title, "title")?;
    let tags = tags
        .iter()
        .map(|tag| metadata_text(tag.as_str().unwrap_or(""), "tag"))
        .collect::<Result<_>>()?;
    Ok((
        Some((title, tags)),
        &source[captures.get(0).expect("matched frontmatter").end()..],
    ))
}

fn metadata_text(value: &str, field: &str) -> Result<String> {
    let plain = value.trim_matches(whitespace);
    check(
        VISIBLE.is_match(plain) && !plain.contains(['\n', '\r']),
        format!("Arc {field} must be a nonempty single line."),
    )?;
    check(!invisible(value), INVISIBLE)?;
    validate_inline_source(plain, 0)?;
    // A plain prefix lets the parser scan this line as inline Markdown even
    // when the title itself starts with a heading or list delimiter.
    let scan = format!("text {plain}");
    validate(&scan, &parse(&scan)?)?;
    Ok(plain.to_owned())
}

fn write_scalar(out: &mut String, value: &str) {
    out.push('"');
    for c in value.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\t' => out.push_str("\\t"),
            '\u{85}' => out.push_str("\\N"),
            '\u{a0}' => out.push_str("\\_"),
            '\u{2028}' => out.push_str("\\L"),
            '\u{2029}' => out.push_str("\\P"),
            '\u{7f}'..='\u{9f}' => {
                let _ = write!(out, "\\x{:02X}", c as u32);
            }
            '\u{fffe}' | '\u{ffff}' => {
                let _ = write!(out, "\\u{:04X}", c as u32);
            }
            _ => out.push(c),
        }
    }
    out.push('"');
}

fn write_frontmatter(title: &str, tags: &[String]) -> String {
    let mut out = "---\ntitle: ".to_owned();
    write_scalar(&mut out, title);
    if tags.is_empty() {
        out.push_str("\ntags: []\n");
    } else {
        out.push_str("\ntags:\n");
        for tag in tags {
            out.push_str("  - ");
            write_scalar(&mut out, tag);
            out.push('\n');
        }
    }
    out.push_str("---\n");
    out
}

fn escaped(out: &mut String, text: &str) {
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            _ => out.push(ch),
        }
    }
}

fn single_tilde(source: &str, range: &Range<usize>) -> bool {
    !source[range.clone()].starts_with("~~")
}

fn visible_text(source: &str, events: &[Spanned<'_>]) -> String {
    let mut out = String::new();
    for (event, span) in events {
        match event {
            Event::Text(text) | Event::Code(text) => out.push_str(text),
            Event::Start(Tag::Strikethrough) | Event::End(TagEnd::Strikethrough)
                if single_tilde(source, span) =>
            {
                out.push('~')
            }
            Event::Start(Tag::Emphasis | Tag::Strong | Tag::Strikethrough)
            | Event::End(TagEnd::Emphasis | TagEnd::Strong | TagEnd::Strikethrough) => {}
            _ => out.push(' '),
        }
    }
    out.split(whitespace)
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

fn render_html(source: &str, events: &[Spanned<'_>]) -> String {
    let mut out = String::new();
    for (i, (event, span)) in events.iter().enumerate() {
        if i > 0 && !inline(event) && !matches!(event, Event::End(_)) && inline(&events[i - 1].0) {
            out.push('\n');
        }
        match event {
            Event::Text(text) => escaped(&mut out, text),
            Event::Code(code) => {
                out.push_str("<code>");
                escaped(&mut out, code);
                out.push_str("</code>");
            }
            Event::HardBreak => out.push_str("<br>\n"),
            Event::SoftBreak => out.push('\n'),
            Event::Rule => out.push_str("<hr>\n"),
            Event::Start(Tag::Paragraph) => out.push_str("<p>"),
            Event::End(TagEnd::Paragraph) => out.push_str("</p>\n"),
            Event::Start(Tag::BlockQuote(_)) => out.push_str("<blockquote>\n"),
            Event::End(TagEnd::BlockQuote(_)) => out.push_str("</blockquote>\n"),
            Event::Start(Tag::List(Some(1))) => out.push_str("<ol>\n"),
            Event::Start(Tag::List(Some(start))) => {
                let _ = writeln!(out, "<ol start=\"{start}\">");
            }
            Event::End(TagEnd::List(true)) => out.push_str("</ol>\n"),
            Event::Start(Tag::List(None)) => out.push_str("<ul>\n"),
            Event::End(TagEnd::List(false)) => out.push_str("</ul>\n"),
            Event::Start(Tag::Item) => {
                out.push_str("<li>");
                if events.get(i + 1).is_some_and(|(next, _)| {
                    !inline(next) && !matches!(next, Event::End(TagEnd::Item))
                }) {
                    out.push('\n');
                }
            }
            Event::End(TagEnd::Item) => out.push_str("</li>\n"),
            Event::Start(Tag::Emphasis) => out.push_str("<em>"),
            Event::End(TagEnd::Emphasis) => out.push_str("</em>"),
            Event::Start(Tag::Strong) => out.push_str("<strong>"),
            Event::End(TagEnd::Strong) => out.push_str("</strong>"),
            Event::Start(Tag::Strikethrough) | Event::End(TagEnd::Strikethrough)
                if single_tilde(source, span) =>
            {
                out.push('~')
            }
            Event::Start(Tag::Strikethrough) => out.push_str("<s>"),
            Event::End(TagEnd::Strikethrough) => out.push_str("</s>"),
            _ => {}
        }
    }
    out
}

fn beat_title(text: &str) -> Value {
    let mut end = text.len();
    let mut chars = text.char_indices().peekable();
    while let Some((i, ch)) = chars.next() {
        if !matches!(ch, '.' | '!' | '?') || !chars.peek().is_some_and(|(_, c)| whitespace(*c)) {
            continue;
        }
        if ch == '.' {
            let word = text[..i]
                .rsplit(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .next()
                .unwrap_or("");
            if ["Dr", "Mr", "Mrs", "Ms", "Prof", "St"]
                .iter()
                .any(|s| word.eq_ignore_ascii_case(s))
            {
                continue;
            }
        }
        end = i + 1;
        break;
    }
    let title = &text[..end];
    if string_len(title) <= 96 {
        return json!({"title": title, "body": text[end..].trim_matches(whitespace)});
    }
    let mut last_space = None;
    let mut clip = title.len();
    for (index, (pos, ch)) in title.char_indices().enumerate() {
        if index != 0 && whitespace(ch) {
            last_space = Some(pos);
        }
        if index == 72 {
            clip = pos;
            break;
        }
    }
    json!({"title": format!("{}…", &title[..last_space.unwrap_or(clip)]), "body": text})
}

fn beats(source: &str, events: &[Spanned<'_>]) -> Result<Vec<Value>> {
    let mut rows = Vec::new();
    let mut depth = 0;
    let mut start = 0;
    for (i, (event, _)) in events.iter().enumerate() {
        match event {
            Event::Start(Tag::Item) => {
                check(depth == 1, "Use 2–8 top-level list items for Beats.")?;
                start = i + 1;
                depth += 1;
            }
            Event::End(TagEnd::Item) => {
                let body = visible_text(source, &events[start..i]);
                check(VISIBLE.is_match(&body), "Each item in Beats needs text.")?;
                rows.push(beat_title(&body));
                depth -= 1;
            }
            Event::Start(_) => depth += 1,
            Event::End(_) => depth -= 1,
            _ => {}
        }
    }
    check((2..=8).contains(&rows.len()), "Beats needs 2–8 list items.")?;
    Ok(rows)
}

struct Section<'a> {
    heading: &'a str,
    content: &'a str,
    events: &'a [Spanned<'a>],
}

fn sections<'a>(
    body: &'a str,
    events: &'a [Spanned<'a>],
    frontmatter: bool,
) -> Result<(Option<String>, Vec<Section<'a>>)> {
    let h1 = matches!(
        events.first(),
        Some((
            Event::Start(Tag::Heading {
                level: HeadingLevel::H1,
                ..
            }),
            _
        ))
    );
    check(
        h1 || frontmatter,
        "Start with # Arc title or frontmatter with title and tags.",
    )?;
    let (title, first) = if h1 {
        let end = events
            .iter()
            .position(|(e, _)| matches!(e, Event::End(TagEnd::Heading(HeadingLevel::H1))))
            .expect("title heading ends");
        (
            Some(metadata_text(
                &visible_text(body, &events[1..end]),
                "title",
            )?),
            end + 1,
        )
    } else {
        (None, 0)
    };
    check(
        matches!(
            events.get(first),
            Some((
                Event::Start(Tag::Heading {
                    level: HeadingLevel::H2,
                    ..
                }),
                _
            ))
        ),
        "Put all arc content within the five named sections.",
    )?;
    let mut headings = Vec::new();
    let mut depth = 0;
    for (index, (event, span)) in events.iter().enumerate().skip(first) {
        match event {
            Event::Start(Tag::Heading { level, .. }) => {
                check(depth == 0 && *level == HeadingLevel::H2, HEADINGS)?;
                headings.push((index, span.end, span.start));
                depth += 1;
            }
            Event::End(TagEnd::Heading(_)) => depth -= 1,
            Event::Start(_) => depth += 1,
            Event::End(_) => depth -= 1,
            _ => {}
        }
    }
    let mut sections = Vec::with_capacity(headings.len());
    for (i, &(index, content_start, _)) in headings.iter().enumerate() {
        let next = headings.get(i + 1);
        let end_event = next.map_or(events.len(), |heading| heading.0);
        let end_byte = next.map_or(body.len(), |heading| {
            body[..heading.2].rfind('\n').map_or(0, |p| p + 1)
        });
        let close = (index + 1..end_event)
            .find(|&j| matches!(events[j].0, Event::End(TagEnd::Heading(_))))
            .expect("section heading ends");
        let heading = if close == index + 1 {
            ""
        } else {
            let start = events[index + 1].1.start;
            let end = events[close - 1].1.end;
            body[start..end].trim_matches(whitespace)
        };
        let content = BLANK_HEAD.replace(&body[content_start..end_byte], "");
        // Replacements here are always slices at the edges of the original text.
        let raw = &body[end_byte - content.len()..end_byte];
        let tail = BLANK_TAIL.find(raw).map_or(raw.len(), |m| m.start());
        sections.push(Section {
            heading,
            content: &raw[..tail],
            events: &events[close + 1..end_event],
        });
    }
    Ok((title, sections))
}

pub fn render_arc(markdown: &str, series: bool) -> Result<Value> {
    check(
        string_len(markdown) <= MAX_LENGTH,
        "Arc Markdown must fit within 6000 characters.",
    )?;
    let source = markdown
        .strip_prefix('\u{feff}')
        .unwrap_or(markdown)
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    let source = BLANK_HEAD.replace(&source, "");
    check(!invisible(&source), INVISIBLE)?;
    let (frontmatter, body) = frontmatter(&source)?;
    let events = parse(body)?;
    validate(body, &events)?;
    let (heading, sections) = sections(body, &events, frontmatter.is_some())?;
    let (title, tags) =
        frontmatter.unwrap_or_else(|| (heading.clone().unwrap_or_default(), Vec::new()));
    check(
        heading.is_none_or(|heading| heading == title),
        "The heading and frontmatter titles must match.",
    )?;

    let count = if series && sections.len() > 5 && (sections.len() - 2) % 3 == 0 {
        (sections.len() - 2) / 3
    } else {
        1
    };
    check(sections.len() == 2 + 3 * count, ORDER)?;
    let last = sections.len() - 1;
    let mut markdown = write_frontmatter(&title, &tags);
    let mut rendered_sections = Vec::new();
    let mut plain = Vec::new();
    for (i, section) in sections.iter().enumerate() {
        let key = if i == 0 {
            0
        } else if i == last {
            4
        } else {
            (i - 1) % 3 + 1
        };
        let heading = SECTIONS[key];
        check(section.heading.eq_ignore_ascii_case(heading), ORDER)?;
        let visible = visible_text(body, section.events);
        check(
            VISIBLE.is_match(&visible),
            format!("The {heading} section needs text."),
        )?;
        plain.push(visible);
        let ep = i.div_ceil(3);
        let slug = if key == 0 || key == 4 || ep == 1 {
            SLUGS[key].to_owned()
        } else {
            format!("{}-{}", SLUGS[key], ep - 1)
        };
        let mut rendered = json!({"heading": heading});
        if count > 1 && i > 0 && i < last {
            rendered["episode"] = json!(ep);
        }
        rendered["slug"] = json!(slug);
        rendered["html"] = json!(render_html(body, section.events));
        rendered_sections.push(rendered);
        let _ = write!(markdown, "\n## {heading}\n\n{}\n", section.content);
    }
    let mut story = Vec::new();
    for episode in 0..count {
        let start = 1 + 3 * episode;
        let mut rows = vec![json!({"title": "Open", "body": plain[start]})];
        rows.extend(beats(body, sections[start + 1].events)?);
        rows.push(json!({"title": "Close", "body": plain[start + 2]}));
        if count > 1 {
            for row in &mut rows {
                row["episode"] = json!(episode + 1);
            }
        }
        story.extend(rows);
    }
    check(
        string_len(&markdown) <= MAX_LENGTH,
        "Canonical arc Markdown must fit within 6000 characters.",
    )?;
    Ok(json!({
        "title": title, "summary": plain[0], "beats": story,
        "sections": rendered_sections, "markdown": markdown,
    }))
}
