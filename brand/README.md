# Heaven brand

The Heaven logo kit: the dashboard uses `SVG/favicon.svg` (sidebar, docs, browser tab) and a rounded version of
`SVG/heaven-app-icon.svg` (login page). Use these files for the iOS app and anything else that shows the logo.

## Colours

| Use | Colour |
|---|---|
| Icon background, sky blue | `#2F6FED` |
| Cloud bars | `#FFFFFF` |
| Status light, gold | `#FFD166` |
| Status light on white backgrounds | `#E0A800` |
| Dark-mode icon background | `#05080E` |
| Dark-mode cloud bars | `#8FB8FF` |
| Wordmark on light backgrounds, ink | `#14213D` |
| Wordmark on dark backgrounds | `#FFFFFF` |
| Dashboard sidebar, dark | `#0B1220` |

- The bars are tilted up by 8°.
- The gold light is left out at 32 and 16 px (favicon), where it's too small to see.
- Wordmark: **Heaven** in **Inter Bold (700)**. In the SVG files the letters are already shapes, so no font needs installing.

## Files
- `SVG/heaven-symbol-blue.svg`: symbol for light backgrounds
- `SVG/heaven-symbol-white.svg`: symbol for dark backgrounds
- `SVG/heaven-symbol-black-mono.svg`, `SVG/heaven-symbol-white-mono.svg`: one colour
- `SVG/heaven-lockup-horizontal-*.svg`, `SVG/heaven-lockup-stacked-*.svg`: icon with the name (light, dark; horizontal also black and white)
- `SVG/heaven-app-icon.svg`, `PNG/heaven-app-icon-1024.png`: app icon, square (iOS rounds the corners)
- `PNG/heaven-app-icon-dark-1024.png`, `PNG/heaven-app-icon-tinted-1024.png`: iOS 18 dark and tinted versions
- `SVG/favicon.svg`, `PNG/favicon-32.png`, `PNG/favicon-16.png`, `PNG/favicon.ico`: browser tab
- `PNG/apple-touch-icon-180.png`: when the dashboard is added to an iPhone home screen

## Web dashboard snippet
```html
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="apple-touch-icon" href="/apple-touch-icon-180.png">
```
