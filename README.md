# Klipper status

BUSY Bar app that shows the status of up to 3 Klipper 3D printers. The app runs on the bar and reads
Moonraker's HTTP API directly over Wi-Fi. No server or bridge is needed. Moonraker must accept requests
without authentication from the bar's IP address.

Status: tested on a real bar (firmware 1.6.2, API 29.1.0) with a real printer (Snapmaker U1, Klipper
`2.0.0-paxx12`, OrcaSlicer files) and with `tools/fake_moonraker.py`.

## Screens

Front screen, 72×16 pixels, captured with `GET /api/screen` and scaled up.

Layout: the title (bold, scrolls when too long) on top; below it a progress bar with a horizontal gradient
and a bright edge at the end of the fill. The bar takes rows 10-15, under 1 px of black; inside it, centered vertically (1 px above and below): the
percentage on the left and the time on the right, after a 5×4 icon drawn by the app (the firmware's
icons are 5×5, 1 px taller than the text). Status words (`DONE`,
`OFFLINE`...) are in the middle.

Printing, page 1: printer name (cyan), hourglass and time left:

![Printing](docs/printing.png)

Printing, page 2: model name (cyan, like the printer name), clock and
finish time (local time of the bar; `22:30+1` when it falls on a later day). The model name is the file
name without the suffixes the slicer adds (`chopper_4slots_v5_PLA_255.9g_12h31m.gcode` →
`chopper 4slots v5`):

![Printing, page 2](docs/printing-end.png)

Page 3, the printer: one spool per filament slot in its color (at most 4); the spool in use blinks once a
second (a 1 px white ring around its core; on a white spool it shows only as a smaller core); the current
layer and `/total` on the right; bed and room temperatures at the bottom left, each after a 5×4 icon (heated
plate, house). When the printer does not print, the right side shows the nozzle temperature (`25C`, `noz`).
A slot the printer reports empty is a grey ring.

![Printer](docs/printer.png)

The slots come from `print_task_config` (Snapmaker U1: `filament_color_rgba`, `filament_exist`); on other
printers, from the filament colors in the file metadata (only while a file is loaded). The slot in use is
`toolhead.extruder` (`extruder` = slot 1, `extruderN` = slot N+1). The room temperature is
`temperature_sensor cavity` (U1) or `temperature_sensor chamber`. The page is skipped when neither slots nor
layers are known.

Print finished (alert: the status LEDs blink green). With several printers, one dot per printer at the
top right, the shown one lit:

![Done](docs/done.png)

Printer not reachable:

![Offline](docs/offline.png)

| State | Title | Bar |
| --- | --- | --- |
| printing | page 1: printer name (cyan); page 2: model name (cyan) | green gradient, `43%` on the left, time left / finish time on the right |
| paused | page 1: printer name (amber); page 2: model name | amber gradient, `43%` on the left, `PAUSE` on the right |
| complete | printer name (green) | full green, `DONE` |
| cancelled | printer name (grey) | full grey, `CANCELLED` |
| error / Klipper shutdown | printer name (red) | full red, `ERROR` |
| Klipper starting | printer name (blue) | full blue, `STARTING` |
| idle (standby) | printer name (white) | empty, `IDLE` (or `HEAT` in amber when a heater has a target), nozzle/bed °C |
| no answer | printer name (dark grey) | empty, `OFFLINE` |
| no answer yet (just started) | printer name (grey) | empty, `...` |
| no printer set | `Klipper` (amber) | `set host: web UI` |

- Progress (percentage and bar): the position in the G-code, between its first and last byte
  (`virtual_sdcard.file_position`, `gcode_start_byte` and `gcode_end_byte` from the file metadata), as
  Mainsail and the U1's screen show it. Without the metadata: `virtual_sdcard.progress`.
- Time left: the slicer estimate (`estimated_time` in the file metadata) × (1 − time progress), where the
  time progress is the slicer's M73 (`display_status.progress`) when the file sets it, else the progress
  above. M73 is based on time, the file position is not, so the two can differ a lot (49 % against 58.5 %
  on the same print). Without an estimate, the time left is extrapolated from the print duration.
- The nozzle temperature is that of the tool in use (`toolhead.extruder`).

## Buttons

- Start/Pause or OK (short press): next screen (next page of the printer, or the next printer). While an
  alert is on: stop the alert.
- Back (short press): stop the alert if one is on, otherwise exit the app.

## Alerts

When a print finishes (green), pauses (amber, e.g. filament runout), or Klipper reports an error (red), the
app shows that printer, blinks the status LEDs either side of Start/Pause every 5 s, and plays the
firmware's `calendar_reminder_ends` sound once. The alert stops after "Alert (min)" or when a button is
pressed. A print cancelled by hand gives no alert. The app must be running to see alerts.

## Settings

Apps → Klipper → Setup on the bar, or the bar's web interface (http://10.0.4.20 over USB, Apps tab).
Text fields (hosts, names) can only be edited in the web interface or the BUSY app, not on the bar. The
app reads its settings when it starts: restart it after a change.

| Group | Setting | Default | Meaning |
| --- | --- | --- | --- |
| Printers | Host 1-3 | empty | Moonraker address: `192.168.1.104`, `printer.local:7125` or `http://...`. Empty = unused |
| Printers | Name 1-3 | empty | Name shown. Empty = the printer's hostname |
| Display | Cycle (s) | 8 | Seconds per screen. A printing printer has 3 pages (status, model, printer), the others 1 or 2 (status, printer) |
| Display | Poll (s) | 10 | Seconds between requests while printing; idle printers: 3× that, at most 60 s |
| Alerts | Alert | LED+sound | Off, LED, or LED+sound |
| Alerts | Alert (min) | 2 | How long the alert repeats without a button press |

Settings can also be set over HTTP (every field must be present):

```sh
curl -s "http://10.0.4.20/api/apps/settings?app_id=dev.bemble.klipper-status"   # read
curl -s -X PUT -d '{"version":1,"values":{...}}' "http://10.0.4.20/api/apps/settings?app_id=dev.bemble.klipper-status"
```

## Build and install

Node.js 24 (`.nvmrc`; the tooling does not support Node 26).

```sh
npm install
tools/deploy.sh            # typecheck, build, install and launch on the bar over USB (10.0.4.20)
tools/deploy.sh 192.168.1.31   # over Wi-Fi, if HTTP access over Wi-Fi is enabled
```

`tools/deploy.sh` does the install by hand (`/api/apps/stage` then `/api/apps/install`): `busy-cli app
install` 0.6.0 stops after the upload on API 29.1.0. It sets `COPYFILE_DISABLE=1` so that macOS `tar`
does not add `._*` files to the package.

Test without a real print: `python3 tools/fake_moonraker.py 7125 60 [file name]` runs a fake Moonraker
that prints for 60 s and then reports "complete". Set a host to `<this computer's IP>:7125`.

`tools/icons.py` writes the two icons in `src/appmeta/`.

## Release

GitHub Actions (`.github/workflows/`):

- `ci.yml`: typecheck and build on every push to `main` and every pull request.
- `release.yml`: on a tag `X.Y.Z`, builds `dev.bemble.klipper-status-X.Y.Z.tgz` and attaches it to the GitHub
  release of that tag (created if needed, with the app's details and generated notes). The tag must equal
  the `version` in `src/appmeta/manifest.json`.

To release: set the same version in `src/appmeta/manifest.json` and `package.json`, commit, then
`git tag X.Y.Z && git push origin X.Y.Z` (or create the release in the GitHub UI with a new tag `X.Y.Z`).
The `.tgz` installs from the bar's web interface (Apps tab, Install app).

## Code

- `src/main.ts`: settings, screen, buttons, rotation, alerts.
- `shared/moonraker.ts`: one Moonraker request per poll (`/printer/objects/query` with only the fields
  shown), `/printer/info` once for the hostname, file metadata once per file for the estimate.
- See `AGENTS.md` for the platform rules (lifecycle, resources, display).

## Notes

- Requests: one at a time, 5 s timeout. On Back, the request in flight is cancelled (`AbortController`),
  otherwise the app would stay open until an unreachable printer's request times out. Checked on the bar:
  with an unreachable printer, the app exits in under 1.5 s.
- An unreachable printer is asked again at the idle interval. A short network loss during a print does not
  hide the end of the print: alerts compare with the last state seen before the loss.
- On the bar, the gaps between requests were not even (6 to 30 s with a 5 s setting during the test).
- After the first install, the apps menu still showed the first icon (night-clock's), even after a
  reinstall. The new icons are on the bar (`/ext/user_assets/dev.bemble.klipper-status/appmeta`).
  A restart of the bar may be needed.
- Every element is always sent, blank or transparent when unused: the bar merges a redrawn element with the
  previous one.
- The bold font is 9 px tall with its descenders. Anchored at the top (`top_left`, `y: 0`) it starts at
  row 2, and 1 px lower still with a `width` (scrolling text); a negative `y` is treated as 0. The title is
  therefore anchored by its bottom (`bottom_left`, `y: 9`): rows 0-8, above the bar (rows 10-15).
- The bar's JavaScript runtime has no `String.prototype.padStart` (the app stopped drawing, log: "Expected a
  function"). Check the build for methods newer than ES2016 before using them.
- Not checked by eye: the LED blink and the sound. The screen part of the alert was checked; the bar
  logged no error for the LED and sound requests.
