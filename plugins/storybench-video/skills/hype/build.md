# Building and finishing (hype, steps 5 and 6)

One builder does picture, graphics and sound for both films, from the shot lists. Plan files and originals stay
unchanged. When a shot does not work in motion, change it and note what and why.

Storybench has no hype renderer yet. Assemble with ffmpeg from the shot lists, or use `render_video` for
straight cuts. Draw custom graphics as HTML frame by frame, with time set from the frame number. Keep the
pieces per shot, so that one changed shot does not render the whole film again.

## The proxy

1. Render both films at half resolution with the complete sound, all text and every transition.
2. Extract frames at every cut, in the middle of every transition and every half second through the drops.
   Look at them (`frames.py sheet`). Fix what is dull, unreadable, misaligned or ugly.
3. Measure each drop: the hit in the sound and the cut in the picture fall within one frame.
4. Register both with `register_artifact` and ask the creator to watch them. Say that they are proxies and
   which choices need an answer. Show this early, before the details are perfect.

Graphics need real easing, weight and light. Use the brand's fonts. Avoid default fades and slideshow pans.

Speech stays clear over the music. Lower the music under it and match the levels of the takes. Use real silence
where the plan asks for it. Mute the picture's own sound in reaction shots. You cannot hear: say which sound
judgements are measurements.

## After approval

The cut is locked: same shots, same order, same music. Polish only what the creator named and what the checks
find. Work on a copy and keep the approved version.

- **Render** both at full quality from the sources, never from the proxy.
- **Picture.** Length and frame count match the shot list. No unplanned black or frozen frames. Text is spelled
  right, readable and inside safe areas.
- **Privacy, on the final pixels.** Run `screen_text.py audit` on both films. Look at every photo, screen and
  transition at full size. Strip metadata. A hit stops delivery until it is fixed and scanned again.
- **Sound.** Whole film at -14 LUFS with a true peak of at most -1 dBTP, measured on the encoded file. Check
  sync on several spoken lines.
- **Credits.** Every track, licensed clip and third-party clip in the film is credited, and nothing that was
  cut is.

Register the finished films as new drafts, long and short, and link each to its proxy with `previousId`. Hand over
the description credits, the reel caption and an honest list of what was checked and what was not. The creator
stages and publishes.
