use super::Changes;

// FILE_NOTIFY_INFORMATION has a 12-byte prefix and an unterminated UTF-16
// name. Both lengths are in bytes. Check both halves of renames, including
// moves between visible and hidden names. Subtree notifications are relative
// to the production root. Never open a path from the notification buffer.
pub(super) fn accumulate(mut bytes: &[u8], changes: &mut Changes) -> Option<()> {
    loop {
        let (header, rest) = bytes.split_first_chunk::<12>()?;
        let next = u32::from_le_bytes(header[..4].try_into().ok()?) as usize;
        let action = u32::from_le_bytes(header[4..8].try_into().ok()?);
        let length = u32::from_le_bytes(header[8..].try_into().ok()?) as usize;
        if !(1..=5).contains(&action) || length == 0 || !length.is_multiple_of(2) {
            return None;
        }
        let (name, _) = rest.get(..length)?.as_chunks::<2>();
        if name.len() == crate::MANIFEST.len()
            && name
                .iter()
                .zip(crate::MANIFEST.bytes())
                .all(|(&[lo, hi], ch)| hi == 0 && lo.eq_ignore_ascii_case(&ch))
        {
            changes.manifest = true;
        } else {
            let mut visible = true;
            for component in name.split(|&[lo, hi]| hi == 0 && matches!(lo, b'\\' | b'/')) {
                visible &= *component.first()? != [b'.', 0];
            }
            changes.files |= visible;
        }
        if next == 0 {
            return Some(());
        }
        if !next.is_multiple_of(4) || next < header.len() + length {
            return None;
        }
        bytes = bytes.get(next..)?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn batch(records: &[(u32, &str)]) -> Vec<u8> {
        let mut bytes = Vec::new();
        for (i, (action, name)) in records.iter().enumerate() {
            let name: Vec<_> = name.encode_utf16().flat_map(u16::to_le_bytes).collect();
            let size = (12 + name.len()).next_multiple_of(4);
            let next = if i + 1 == records.len() {
                0
            } else {
                size as u32
            };
            bytes.extend(next.to_le_bytes());
            bytes.extend(action.to_le_bytes());
            bytes.extend((name.len() as u32).to_le_bytes());
            bytes.extend(name);
            bytes.resize(bytes.len().next_multiple_of(4), 0);
        }
        bytes
    }

    #[test]
    fn metadata_does_not_hide_visible_changes_in_the_same_or_next_batch() {
        let mut changes = Changes::default();
        accumulate(
            &batch(&[
                (1, ".storybench.json.id.tmp"),
                (3, ".storybench"),
                (2, ".journal"),
            ]),
            &mut changes,
        )
        .unwrap();
        assert!(!changes.files && !changes.manifest);
        accumulate(
            &batch(&[(4, ".storybench.json.id.tmp"), (5, ".storybench.json")]),
            &mut changes,
        )
        .unwrap();
        assert!(!changes.files && changes.manifest);
        for (old, new) in [(".temp", "🦦"), ("Assets", ".moved")] {
            let mut mixed = Changes::default();
            accumulate(
                &batch(&[(4, old), (5, new), (3, ".STORYBENCH.JSON")]),
                &mut mixed,
            )
            .unwrap();
            assert!(mixed.files && mixed.manifest);
        }
        // U+012E starts with the same low byte as a dot.
        accumulate(&batch(&[(3, "Į.txt")]), &mut changes).unwrap();
        assert!(changes.files && changes.manifest);
    }

    #[test]
    fn subtree_events_filter_each_component_and_only_track_the_root_manifest() {
        let mut changes = Changes::default();
        accumulate(
            &batch(&[
                (3, r"Assets\.editor"),
                (3, r"Assets\.staging\Clip.mov"),
                (3, r".storybench-video\arcs\index.json"),
                (3, r"Deep\Child\.storybench.json"),
            ]),
            &mut changes,
        )
        .unwrap();
        assert!(!changes.files && !changes.manifest);
        for (old, new) in [
            (r"Assets\.staging\Clip.mov", r"Assets\Gallery\Clip.mov"),
            (r"Assets\Į\Frame.txt", r"Assets\.hidden\Frame.txt"),
        ] {
            let mut moved = Changes::default();
            accumulate(&batch(&[(4, old), (5, new)]), &mut moved).unwrap();
            assert!(moved.files && !moved.manifest);
        }
    }

    #[test]
    fn overflow_and_broken_records_require_reconciliation() {
        let bytes = batch(&[(1, ".temp"), (2, "visible")]);
        for size in 0..bytes.len() - 2 {
            assert!(accumulate(&bytes[..size], &mut Changes::default()).is_none());
        }
        for (at, value) in [
            (0, 4u32),
            (0, u32::MAX),
            (4, 6),
            (8, 0),
            (8, 3),
            (8, u32::MAX - 1),
        ] {
            let mut broken = bytes.clone();
            broken[at..at + 4].copy_from_slice(&value.to_le_bytes());
            assert!(accumulate(&broken, &mut Changes::default()).is_none());
        }
    }
}
