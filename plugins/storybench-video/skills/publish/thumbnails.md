# Rendering the thumbnails (publish, step 4)

For custom channel layouts use [the thumbnails skill](../thumbnails/SKILL.md). The following describes the classic renderer. Pill, chips and subtitle are optional.

**Shorts are portrait.** A Short (release format `short`) gets 1080×1920 thumbnails: crop the still 9:16 (for example
`crop=ih*9/16:ih:X:0`, or a tall region of a vertical export) and pass `--layout vertical` instead of the brand's
layout. Long videos stay 1280×720.

For whoever renders them. The ideas are decided already: each thumbnail's headline, sub, pill, chips and the
moment of the recording its graphic comes from. This file is how to make the files. Change no wording; if a
line does not fit, say so and send the numbers back.

`P` is the package's `tools` folder, two levels above this file's folder (`../../tools`).
Paths here can hold spaces (a folder named "Content Creation"): set it quoted, `P="…/tools"`, and keep the
quotes around `"$P"`, `"$B"` and every path you type.
`python3 "$P"/channel.py show` prints the brand file (`$B`) and the facecam box. Run from the video folder
(`content/<video>/`).

## Steps

1. **The graphic.** A crop of the recording at the chosen moment, **from the blurred working copy** (usually
   `work/source-masked.mp4`), never from the original clips. Find the crop on a gridded still, then cut it at
   full size:

   ```sh
   python3 "$P"/frames.py still work/source-masked.mp4 12:34 work/thumb/still-a.jpg --grid 200      # coordinates are source pixels
   ffmpeg -hide_banner -loglevel error -ss 12:34 -i work/source-masked.mp4 -frames:v 1 -vf crop=400:500:X:Y work/thumb/card-a.png
   ```

   Crop 4:5 (for example 400x500), tight enough that its largest text is readable when the thumbnail is 320 px
   wide. Choose a frame without the mouse pointer over the subject.

2. **The thumbnail.** All use the brand's layout (`thumbnail.layout` in the brand file; `thumbnail.py` picks it
   up when `--layout` is left out). The layouts and what each wants are at the top of `thumbnail.py`. For the
   `card` layout (short title on the left, one graphic as a tilted card on the right, the face in a circle over
   the card's lower corner):

   ```sh
   python3 "$P"/thumbnail.py "$B" thumbnails/thumb-a-<word>.jpg \
       --image work/thumb/card-a.png --image thumbnails/headshot.jpg \
       --pill "PRODUCT · PLATFORM" --line "First line" --line "b:second line." \
       --sub "A short line under it" --chips "ONE / TWO / THREE"
   ```

   The `b:` prefix puts a line in the brand's highlight colour. For a library portrait, substitute its path for `thumbnails/headshot.jpg`. Omit the face argument when disabled.

3. **Look at them** together, at full size and scaled to 320 px wide (180 px wide for a Short). Fix anything that collides or cannot be
   read by changing the crop or the size; a headline or sub that is too long goes back to whoever wrote it.

4. Keep every proof under Assets. Attach options to the staged release in Storybench.
