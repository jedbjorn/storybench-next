use std::{
    cmp::Ordering,
    net::{Ipv4Addr, Ipv6Addr},
    sync::LazyLock,
};

use anyhow::{Result, anyhow, ensure};
use chrono::{DateTime, NaiveDate, Utc};
use regex::Regex;
use serde_json::Value;

pub(super) fn pattern(expression: &str) -> Result<Regex> {
    // ECMAScript's word and digit classes use ASCII, including in Unicode mode.
    let mut rewritten = String::new();
    let mut chars = expression.chars().peekable();
    let mut in_class = false;
    while let Some(ch) = chars.next() {
        match ch {
            '[' if !in_class && chars.peek() == Some(&']') => {
                chars.next();
                rewritten.push_str(r"[^\s\S]");
            }
            '[' if !in_class && chars.peek() == Some(&'^') => {
                chars.next();
                if chars.peek() == Some(&']') {
                    chars.next();
                    rewritten.push_str(r"[\s\S]");
                } else {
                    rewritten.push_str("[^");
                    in_class = true;
                }
            }
            '[' => {
                if in_class {
                    rewritten.push('\\');
                }
                in_class = true;
                rewritten.push(ch);
            }
            ']' => {
                in_class = false;
                rewritten.push(ch);
            }
            '&' | '~' if in_class => {
                rewritten.push('\\');
                rewritten.push(ch);
            }
            '.' if !in_class => rewritten.push_str(r"[^\n\r\u{2028}\u{2029}]"),
            '\\' => match chars.next() {
                Some('d') => rewritten.push_str(if in_class { "0-9" } else { "[0-9]" }),
                Some('w') => rewritten.push_str(if in_class { "A-Za-z0-9_" } else { "[A-Za-z0-9_]" }),
                Some('D') => rewritten.push_str("[^0-9]"),
                Some('W') => rewritten.push_str("[^A-Za-z0-9_]"),
                Some('b') if in_class => rewritten.push_str(r"\x08"),
                Some('b') => rewritten.push_str(r"(?-u:\b)"),
                Some('B') if !in_class => rewritten.push_str(r"(?-u:\B)"),
                Some('s') => rewritten.push_str(r"[\t-\r\x20\u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]"),
                Some('S') => rewritten.push_str(r"[^\t-\r\x20\u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]"),
                Some(ch) => {
                    rewritten.push('\\');
                    rewritten.push(ch);
                }
                None => rewritten.push('\\'),
            },
            _ => rewritten.push(ch),
        }
    }
    Ok(Regex::new(&rewritten)?)
}

pub(super) fn matches(name: &str, value: &Value) -> bool {
    if let Some(number) = value.as_f64() {
        return match name {
            "int32" => {
                number.fract() == 0.0 && (i32::MIN as f64..=i32::MAX as f64).contains(&number)
            }
            "int64" => number.fract() == 0.0,
            _ => true,
        };
    }
    let Some(value) = value.as_str() else {
        return true;
    };
    match name {
        "date" => date(value),
        "time" | "iso-time" => time(value, name == "time"),
        "date-time" | "iso-date-time" => value
            .split_once(|ch: char| matches!(ch, 'T' | 't') || ch.is_whitespace())
            .is_some_and(|(day, clock)| date(day) && time(clock, name == "date-time")),
        "ipv4" => value.parse::<Ipv4Addr>().is_ok(),
        "ipv6" => value.parse::<Ipv6Addr>().is_ok(),
        "uri" | "uri-reference" => uri(value, name == "uri"),
        "url" => web_url(value),
        "duration" if value == "P" => false,
        "hostname" => hostname(value),
        "regex" => pattern(value).is_ok(),
        other => PATTERNS
            .iter()
            .find(|(format, _)| *format == other)
            .is_none_or(|(_, pattern)| pattern.is_match(value)),
    }
}

const FORMAT_LIMITS: &[(&str, Ordering, bool)] = &[
    ("formatMinimum", Ordering::Less, false),
    ("formatMaximum", Ordering::Greater, false),
    ("formatExclusiveMinimum", Ordering::Less, true),
    ("formatExclusiveMaximum", Ordering::Greater, true),
];

pub(super) fn prepare_limits(schema: &Value) -> Result<()> {
    for (keyword, _, _) in FORMAT_LIMITS {
        if let Some(limit) = schema.get(*keyword) {
            let invalid = "Invalid Canva output format limit.";
            let format = schema["format"].as_str().ok_or_else(|| anyhow!(invalid))?;
            ensure!(limit.is_string(), invalid);
            let unordered = matches!(
                format,
                "ipv4"
                    | "ipv6"
                    | "uri"
                    | "uri-reference"
                    | "url"
                    | "hostname"
                    | "regex"
                    | "int32"
                    | "int64"
                    | "float"
                    | "double"
            ) || PATTERNS.iter().any(|(name, _)| *name == format);
            ensure!(!unordered, invalid);
        }
    }
    Ok(())
}

pub(super) fn limits_match(schema: &Value, value: &str) -> bool {
    let Some(format) = schema["format"].as_str() else {
        return true;
    };
    FORMAT_LIMITS.iter().all(|(keyword, invalid, exclusive)| {
        schema[*keyword].as_str().is_none_or(|limit| {
            let order = match format {
                "date" if !limit.is_empty() => Some(value.cmp(limit)),
                "date-time" => timestamp(value)
                    .zip(timestamp(limit))
                    .map(|(a, b)| a.cmp(&b)),
                "time" => time_stamp(value)
                    .zip(time_stamp(limit))
                    .map(|(a, b)| a.cmp(&b)),
                "iso-time" => clock(value).zip(clock(limit)).map(|(a, b)| a.cmp(b)),
                "iso-date-time" => date_time(value).zip(date_time(limit)).and_then(
                    |((a, a_clock), (b, b_clock))| {
                        Some(a.cmp(b))
                            .filter(|order| *order != Ordering::Equal)
                            .or_else(|| {
                                time_stamp(a_clock)
                                    .zip(time_stamp(b_clock))
                                    .map(|(a, b)| a.cmp(&b))
                            })
                    },
                ),
                _ => None,
            };
            order.is_none_or(|order| order != *invalid && (!exclusive || order != Ordering::Equal))
        })
    })
}

fn date_time(value: &str) -> Option<(&str, &str)> {
    value.split_once(|ch: char| matches!(ch, 'T' | 't') || ch.is_whitespace())
}

fn timestamp(value: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|time| time.to_utc())
}

fn time_stamp(value: &str) -> Option<DateTime<Utc>> {
    timestamp(&format!("2020-01-01T{value}"))
}

fn clock(value: &str) -> Option<&str> {
    time(value, false).then(|| value.split(['z', 'Z', '+', '-']).next().unwrap_or_default())
}

static PATTERNS: LazyLock<Vec<(&str, Regex)>> = LazyLock::new(|| {
    [
        ("duration", r"^P(?:[0-9]+W|(?:[0-9]+Y)?(?:[0-9]+M)?(?:[0-9]+D)?(?:T(?:[0-9]+H(?:[0-9]+M)?(?:[0-9]+S)?|[0-9]+M(?:[0-9]+S)?|[0-9]+S))?)$"),
        ("email", r"(?i-u)^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$"),
        ("uuid", r"(?i-u)^(?:urn:uuid:)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$"),
        ("json-pointer", r"^(?:/(?:[^~/]|~[01])*)*$"),
        ("json-pointer-uri-fragment", r"(?i-u)^#(?:/(?:[a-z0-9_.!$&'()*+,;:=@-]|%[0-9a-f]{2}|~[01])*)*$"),
        ("relative-json-pointer", r"^(?:0|[1-9][0-9]*)(?:#|(?:/(?:[^~/]|~[01])*)*)$"),
        ("uri-template", r#"(?i)^(?:[^\x00-\x20"'<>%\\^`{|}]|%[0-9a-f]{2}|\{[+#./;?&=,!@|]?(?:(?:[a-z0-9_]|%[0-9a-f]{2})+(?::[1-9][0-9]{0,3}|\*)?)(?:,(?:[a-z0-9_]|%[0-9a-f]{2})+(?::[1-9][0-9]{0,3}|\*)?)*\})*$"#),
        ("byte", r"(?m)^(?:[a-zA-Z0-9+/]{4})*(?:[a-zA-Z0-9+/]{2}==|[a-zA-Z0-9+/]{3}=)?$"),
    ]
    .into_iter()
    .map(|(name, p)| (name, Regex::new(p).expect("AJV format pattern")))
    .collect()
});

fn date(value: &str) -> bool {
    static DATE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$").unwrap());
    DATE.is_match(value) && NaiveDate::parse_from_str(value, "%Y-%m-%d").is_ok()
}

fn time(value: &str, timezone_required: bool) -> bool {
    static TIME: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i-u)^([0-9]{2}):([0-9]{2}):([0-9]{2}(?:\.[0-9]+)?)(z|([+-])([0-9]{2})(?::?([0-9]{2}))?)?$").unwrap()
    });
    let Some(parts) = TIME.captures(value) else {
        return false;
    };
    let integer = |index| {
        parts
            .get(index)
            .map_or(0, |value| value.as_str().parse::<i32>().unwrap())
    };
    let (hour, minute, seconds) = (integer(1), integer(2), parts[3].parse::<f64>().unwrap());
    let (offset_hour, offset_minute) = (integer(6), integer(7));
    if offset_hour > 23 || offset_minute > 59 || (timezone_required && parts.get(4).is_none()) {
        return false;
    }
    if hour <= 23 && minute <= 59 && seconds < 60.0 {
        return true;
    }
    let sign = if parts.get(5).is_some_and(|p| p.as_str() == "-") {
        -1
    } else {
        1
    };
    let utc_minute = minute - offset_minute * sign;
    let utc_hour = hour - offset_hour * sign - i32::from(utc_minute < 0);
    matches!(utc_hour, 23 | -1) && matches!(utc_minute, 59 | -1) && seconds < 61.0
}

fn hostname(value: &str) -> bool {
    static LABEL: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i-u)^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$").unwrap());
    let value = value.strip_suffix('.').unwrap_or(value);
    value.len() <= 253 && value.split('.').all(|label| LABEL.is_match(label))
}

fn uri(value: &str, absolute: bool) -> bool {
    static CHARS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i-u)^(?:[a-z0-9_.!$&'"()*+,;:=@/?#~\[\]-]|%[0-9a-f]{2})*$"#).unwrap()
    });
    static SCHEME: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i-u)^[a-z][a-z0-9+.\-]*:").unwrap());
    (!absolute || SCHEME.is_match(value))
        && CHARS.is_match(value)
        && value.bytes().filter(|byte| *byte == b'#').count() <= 1
        && (!value.contains(['[', ']'])
            || url::Url::options()
                .base_url(Some(&url::Url::parse("https://example.invalid").unwrap()))
                .parse(value)
                .is_ok())
}

fn web_url(value: &str) -> bool {
    let Some((scheme, address)) = value.split_once("://") else {
        return false;
    };
    if !matches!(
        scheme.to_ascii_lowercase().as_str(),
        "http" | "https" | "ftp"
    ) || address.chars().any(char::is_whitespace)
    {
        return false;
    }
    let authority = address.split('/').next().unwrap_or_default();
    let authority = authority.rsplit('@').next().unwrap_or_default();
    let name = match authority.rsplit_once(':') {
        Some((host, port))
            if (2..=5).contains(&port.len()) && port.bytes().all(|b| b.is_ascii_digit()) =>
        {
            host
        }
        Some(_) => return false,
        None => authority,
    };
    if let Ok(ip) = name.parse::<Ipv4Addr>() {
        return !ip.is_private()
            && !ip.is_loopback()
            && !ip.is_link_local()
            && matches!(ip.octets()[0], 1..=223)
            && matches!(ip.octets()[3], 1..=254);
    }
    name.rsplit_once('.').is_some_and(|(_, tld)| {
        tld.chars().count() >= 2
            && tld
                .chars()
                .all(|c| c.is_ascii_alphabetic() || ('\u{a1}'..='\u{ffff}').contains(&c))
    }) && url::Url::parse(value).is_ok()
}
