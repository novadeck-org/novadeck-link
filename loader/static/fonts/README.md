# The loader's fonts

Subsets of the three fonts the Novadeck app draws its sign-in screen with, so the loader reads as the
app does. All three are SIL Open Font License 1.1 (the LICENSE files beside them). The build serves them
at `/loader/fonts/<name>-<sha256>.woff2`, cached for good.

- `Inter-loader.woff2`: Inter 4.1, the app's own build (`frontend/ui/src/assets/fonts/InterVariable.woff2`),
  weights 400 to 500 with the optical size axis, Basic Latin and the punctuation the screens use,
  and the features the app turns on (`cv05`, `cv08`, `zero`, `tnum`).
- `JetBrainsMono-loader.woff2`: JetBrains Mono (Fontsource's `jetbrains-mono-latin-wght-normal.woff2`),
  fixed at weight 400, Basic Latin: the address under the intro and a close's small print.
- `Archivo-wordmark.woff2`: Archivo (Fontsource's `archivo-latin-standard-normal.woff2`), fixed at
  weight 700 and width 118, the letters of "Novadeck" only: the wordmark, as the app sets it.

Made with fontTools:

```sh
fonttools varLib.instancer InterVariable.woff2 wght=400:500 -o inter.ttf
pyftsubset inter.ttf --flavor=woff2 --output-file=Inter-loader.woff2 \
  --unicodes="U+0020-007E,U+00A0,U+00B7,U+2013,U+2014,U+2018,U+2019,U+201C,U+201D,U+2026,U+2192" \
  --layout-features='kern,liga,calt,cv05,cv08,zero,tnum'
fonttools varLib.instancer archivo-latin-standard-normal.woff2 wght=700 wdth=118 -o archivo.ttf
fonttools varLib.instancer jetbrains-mono-latin-wght-normal.woff2 wght=400 -o mono.ttf
pyftsubset mono.ttf --unicodes=U+0020-007E --layout-features='' --name-IDs='*' --flavor=woff2 --output-file=JetBrainsMono-loader.woff2
pyftsubset archivo.ttf --text=Novadeck --layout-features=kern --name-IDs='*' --flavor=woff2 --output-file=Archivo-wordmark.woff2
```

A screen's words outside the Inter subset fall back to the system's sans.
