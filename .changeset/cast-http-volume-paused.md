---
'web': patch
'@renaissance/core': patch
---

Casting works from a plain-http page such as `http://localhost`: the security policy now lets Google's Cast sender load its other scripts there too. When casting starts, the volume slider shows the TV's volume, so the first nudge moves it from there instead of jumping it; and casting a paused song says it is paused on the TV, not playing.
