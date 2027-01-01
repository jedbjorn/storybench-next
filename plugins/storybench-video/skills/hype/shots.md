# Planning both films (hype, step 4)

One director writes the whole plan, so that it has one voice. The builder works from it alone: leave no
creative decision open. Look at every item before planning around it.

Write these into the episode's `edit/` folder:

1. **concept.md**, one page. The idea that makes this film unlike others of its kind, the emotional arc, a
   running motif or joke, the look, and the last frame and last sound.
2. **tempo.md**. The energy curve of each film as a table: start, end, energy 0 to 10, average shot length,
   music section and what happens.
3. **main.shots.json** and **reel.shots.json**. Every shot of each film, in the format at the top of
   `shotlist.py`.
4. **transitions.md**. A handful of signature transitions, described frame by frame. Each has a reason to
   exist in this story. Save the biggest for the drops. Most cuts stay plain cuts.

## The curve

- **The quiet open.** Slow and tense, never empty. A question, a fear or an odd image.
- **The climb.** Shots get shorter as the music builds. Small wins and failures go here.
- **A drop lands on a milestone.** The picture changes on the same frame as the hit. Two or three drops are
  enough, and the last is the biggest. What matters less belongs in a climb.
- **A breath after each drop.** A joke, a face, a silence. Without it the next climb has nowhere to start.
- **The cliffhanger.** Cut away before the reveal is complete. Tease only something real.

The creator's own face, voice and work carry the film. Statistics are proof: one number at a time, large, and
on screen long enough to read. Cut any stretch that only lists things.

## The reel

A separate film with one storyline, never a crop of the main one. Its hook works in the first two seconds and
with the sound off. Caption speech word for word. Keep text clear of the platform's top, bottom and right-hand
controls. Choose the framing of each shot for the vertical frame.

## Third-party clips

Keep them short and transformed by the edit, keep their context and credit each one. Every one has a
fallback in the shot list, so that the film still works when the creator asks for it to go.

## Check the lists

```sh
python3 "$P"/shotlist.py check edit/main.shots.json edit/reel.shots.json
```

`P` is the tools folder from `pipeline_skill`, quoted. The check covers gaps and overlaps, missing files, sources
that run out, sound, credits, fallbacks, and drops that miss their frame or the hit in the track. Its table shows
the average shot length per beat: it should fall through each climb. Fix the list until the result is clean.
It cannot judge the film. Read the plan once as a viewer and cut whatever is merely fine.

Show the creator the concept, the drops and the ending before the build starts.
