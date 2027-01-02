use std::path::Path;

use super::media::{CELL_HEIGHT, CELL_WIDTH, Frame, read_frames};
use super::{GRID_INTERVAL, GRID_SIZE, Grid, MAX_CANDIDATES, Source, Strategy};
use storybench_core::{Result, error};

#[derive(Clone, Copy)]
pub(super) struct GridSlot {
    pub source: usize,
    pub start: f64,
    pub end: f64,
    pub number: usize,
    pub cell: usize,
}

pub(super) fn grid_plan(sources: &[Source<'_>], page: usize) -> Result<(Grid, Vec<GridSlot>)> {
    let mut total = 0;
    let mut slots = Vec::new();
    let first = (page - 1) * GRID_SIZE;
    for (index, source) in sources.iter().enumerate() {
        let count = ((source.end - source.start) / GRID_INTERVAL as f64).ceil() as usize;
        let start = first.saturating_sub(total);
        let end = (first + GRID_SIZE).saturating_sub(total).min(count);
        for ordinal in start..end {
            let start = source.start + (ordinal * GRID_INTERVAL) as f64;
            slots.push(GridSlot {
                source: index,
                start,
                end: (start + GRID_INTERVAL as f64).min(source.end),
                number: total + ordinal + 1,
                cell: total + ordinal - first + 1,
            });
        }
        total += count;
    }
    if slots.is_empty() {
        return Err(error(400, "Grid page is outside the available footage."));
    }
    let grid = Grid {
        page,
        pages: total.div_ceil(GRID_SIZE),
        total_slots: total,
        interval_seconds: GRID_INTERVAL,
    };
    Ok((grid, slots))
}

#[derive(Clone, Copy)]
pub(super) struct Assignment {
    pub source: usize,
    count: usize,
    duration: f64,
    fraction: f64,
    scan: bool,
}

pub(super) fn overview_plan(sources: &[Source<'_>], budget: usize) -> Vec<Assignment> {
    let ready: Vec<_> = sources
        .iter()
        .enumerate()
        .filter_map(|(index, source)| {
            (source.end > source.start).then_some((index, source.end - source.start))
        })
        .collect();
    let count = ready.len().min(budget);
    let longest = ready
        .iter()
        .map(|(_, duration)| *duration)
        .fold(0.0, f64::max);
    let mut chosen = Vec::with_capacity(count);
    if count > 1 {
        chosen.extend([0, ready.len() - 1]);
    }
    while chosen.len() < count {
        let mut best = 0;
        let mut score = -1.0;
        for (index, (_, duration)) in ready.iter().enumerate() {
            if chosen.contains(&index) {
                continue;
            }
            let gap = chosen
                .iter()
                .map(|prior| index.abs_diff(*prior))
                .min()
                .unwrap_or(0);
            let rank = gap as f64 / ready.len() as f64 + 0.45 * (duration / longest).sqrt();
            if rank > score {
                best = index;
                score = rank;
            }
        }
        chosen.push(best);
    }
    chosen.sort_unstable();
    let mut quota: Vec<_> = chosen
        .into_iter()
        .enumerate()
        .map(|(order, index)| Assignment {
            source: ready[index].0,
            duration: ready[index].1,
            count: 1,
            fraction: [1.0 / 3.0, 0.5, 2.0 / 3.0][order % 3],
            scan: false,
        })
        .collect();
    for _ in count..budget {
        let mut best = None;
        let mut score = -1.0;
        for (index, item) in quota.iter().enumerate() {
            let rank = item.duration.sqrt() / item.count as f64;
            if item.count < (item.duration / 0.6).ceil() as usize && rank > score {
                best = Some(index);
                score = rank;
            }
        }
        let Some(next) = best else {
            break;
        };
        quota[next].count += 1;
    }
    let mut scan_time = 36.0;
    for item in &mut quota {
        item.scan = item.count > 1 && item.duration <= 20.0 && item.duration <= scan_time;
        if item.scan {
            scan_time -= item.duration;
        }
    }
    quota
}

fn difference(left: &[u8], right: &[u8]) -> f64 {
    let mut total = 0;
    let mut count = 0;
    for y in (4..CELL_HEIGHT).step_by(8) {
        for x in (4..CELL_WIDTH).step_by(8) {
            let offset = (y * CELL_WIDTH + x) * 3;
            for channel in offset..offset + 3 {
                total += u32::from(left[channel].abs_diff(right[channel]));
                count += 1;
            }
        }
    }
    f64::from(total) / f64::from(count)
}

fn pick_changes(candidates: Vec<Frame>, start: f64, end: f64, count: usize) -> Vec<Frame> {
    if candidates.len() <= count {
        return candidates;
    }
    let changes: Vec<_> = std::iter::once(0.0)
        .chain(
            candidates
                .windows(2)
                .map(|pair| difference(&pair[1].pixels, &pair[0].pixels)),
        )
        .collect();
    let width = (end - start) / count as f64;
    let mut selected = Vec::new();
    for cell in 0..count {
        let origin = start + cell as f64 * width;
        let center = origin + width / 2.0;
        let mut best = None;
        let mut best_score = f64::NEG_INFINITY;
        for (index, (frame, change)) in candidates.iter().zip(&changes).enumerate() {
            if frame.time < origin - 1e-6 || frame.time >= origin + width {
                continue;
            }
            let change_bonus = if *change >= 10.0 {
                2.0 + change / 255.0
            } else {
                0.0
            };
            let score = change_bonus - (frame.time - center).abs() / width;
            if score > best_score {
                best = Some(index);
                best_score = score;
            }
        }
        if let Some(index) = best
            && selected
                .last()
                .is_none_or(|&prior: &usize| candidates[prior].time != candidates[index].time)
        {
            selected.push(index);
        }
    }
    let mut candidates: Vec<_> = candidates.into_iter().map(Some).collect();
    selected
        .into_iter()
        .filter_map(|index| candidates[index].take())
        .collect()
}

pub(super) async fn first_frame(
    folder: &Path,
    source: &Source<'_>,
    start: f64,
    end: f64,
) -> Option<Frame> {
    read_frames(folder, source, start, end, 1)
        .await
        .into_iter()
        .next()
}

pub(super) async fn overview_frames(
    folder: &Path,
    source: Source<'_>,
    item: Assignment,
) -> (Vec<Frame>, Strategy, usize) {
    let Assignment {
        count,
        duration,
        fraction,
        scan,
        ..
    } = item;
    let Source { start, end, .. } = source;
    if scan {
        let candidates = read_frames(folder, &source, start, end, MAX_CANDIDATES).await;
        let total = candidates.len();
        if total > 0 {
            return (
                pick_changes(candidates, start, end, count),
                Strategy::Scan,
                total,
            );
        }
    }
    let mut frames = Vec::new();
    for index in 0..count {
        let first = start + index as f64 * duration / count as f64;
        let last = if index + 1 == count {
            end
        } else {
            start + (index + 1) as f64 * duration / count as f64
        };
        let offset = if count == 1 && duration > 20.0 {
            fraction
        } else {
            0.5
        };
        let center = first + (last - first) * offset;
        let frame = match first_frame(folder, &source, center, last).await {
            Some(frame) => Some(frame),
            None => first_frame(folder, &source, first, last).await,
        };
        frames.extend(frame);
    }
    let total = frames.len();
    (frames, Strategy::Seek, total)
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::*;

    fn source(duration: f64) -> Source<'static> {
        Source {
            input: &Value::Null,
            start: 0.0,
            end: duration,
            duration: Some(duration),
            stream: Some(0),
            issue: None,
        }
    }

    #[test]
    fn overview_prefers_endpoints_then_longer_clips_and_bounds_total_scan_time() {
        let sources = [
            source(8.0),
            source(600.0),
            source(20.0),
            source(20.0),
            source(20.0),
        ];
        let chosen = overview_plan(&sources, 3);
        assert_eq!(
            chosen.iter().map(|row| row.source).collect::<Vec<_>>(),
            [0, 1, 4]
        );
        let short = [source(20.0), source(16.0), source(12.0)];
        let chosen = overview_plan(&short, 9);
        assert_eq!(
            chosen.iter().map(|row| row.scan).collect::<Vec<_>>(),
            [true, true, false]
        );
    }

    #[test]
    fn grid_page_offsets_continue_across_sources_and_honor_focus() {
        let mut sources = [source(93.0), source(31.0)];
        let (grid, slots) = grid_plan(&sources, 2).unwrap();
        assert_eq!((grid.page, grid.pages, grid.total_slots), (2, 2, 14));
        assert_eq!(
            (
                slots[0].source,
                slots[0].number,
                slots[0].cell,
                slots[0].start
            ),
            (1, 11, 1, 0.0)
        );
        sources[0].end = 0.0;
        sources[1].start = 6.5;
        let (_, slots) = grid_plan(&sources, 1).unwrap();
        assert_eq!(
            slots
                .iter()
                .map(|slot| (slot.start, slot.end))
                .collect::<Vec<_>>(),
            [(6.5, 16.5), (16.5, 26.5), (26.5, 31.0)]
        );
        assert!(grid_plan(&sources, 2).is_err());
    }
}
