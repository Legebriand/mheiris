# mheiris

A quiet local companion for **Petit Planet**. It reads the network traffic your
own game already sends, understands it, and can handle the repetitive parts of
play: catching creatures, eating before stamina runs out, cooking your usual
dish, reloading an empty scene, gathering and watering. It also serves a
**local-only web radar** at `127.0.0.1` with a 2D creature map, Chinese names,
static rarity, icons and manual capture.

Everything runs on your own PC. Nothing is uploaded, and there is no account to
create.

**[Read the guide](START-HERE.html)** &middot; open it in any browser.

---

## Quick start

1. Keep the whole folder together somewhere normal, such as `Documents\mheiris`.
2. Double-click **`mheiris.cmd`** and click **Yes** on the Windows prompt.
3. Start Petit Planet and log in. If the game was already running, change scene once.
4. Watch the panel fill in. The console prints a `web radar:` URL and opens it
   in your browser (the URL contains a local access token after `#t=`).
5. Type `help` for commands.

To stop: close the window, press <kbd>Ctrl</kbd>+<kbd>C</kbd>, type `quit`, or
run **`Stop-mheiris.cmd`**.

Windows asks for Administrator each start because reading game packets needs the
capture driver. That is expected.

## What it does

| Feature | Behaviour |
| --- | --- |
| Auto capture | Catches creatures as they appear, never faster than 500 ms apart |
| Capture policy | Skips confirmed prismatic creatures by default (`skipPrismatic`); unknown prismatic can be caught or skipped |
| Auto eat | Eats a meal when stamina drops below a set percentage (default 15%) |
| Auto cook | Keeps a learned dish stocked, preferring Catch of the Day |
| Auto gather | Picks drops, chops trees, harvests plants after learning one action per category |
| Auto water | Waters dry flowers in range after learning the watering action |
| Scene reload | Refreshes an empty scene so new creatures appear |
| Fast travel | Replays a travel point the game itself has used; rename/delete points |
| Local web radar | 2D Canvas radar at `127.0.0.1` with search/filter, creature icons, details, manual capture, automation controls, history + CSV, Chinese/English switch, gold/prismatic alerts |
| Offline replay | `--replay <dump.jsonl>` feeds a recording through the decoder with no capture, relay or browser |

Learning happens from your own traffic. Auto capture works immediately with a
generic request that your first real catch replaces. Auto cook, auto eat,
gather and watering each need one normal in-game action once.

## Local web radar

- Started automatically by `cli.js`; URL looks like
  `http://127.0.0.1:<random port>/#t=<random token>`. The page keeps the token
  in `sessionStorage` and sends it as `Authorization: Bearer ...` on every API
  call. Keep this URL to yourself; it is the key to the local API.
- Options: `--web-port <n>` (0 = random free port), `--no-web`, `--no-open`.
- The server binds `127.0.0.1` only, rejects foreign `Host` headers, requires
  same-origin JSON `POST` requests (<= 64 KB), sends no CORS headers and uses a
  strict CSP. It has no external dependencies and loads nothing from the internet.
- The page is plain HTML/CSS/JS under `server/web/`; icons live in
  `server/web/icons/creatures/<configId>.png`.
- What you can do on the page: zoom/pan the radar, click points for details
  (Chinese/English name, ID, static rarity, prismatic yes/no/unknown, codex
  habitat, coordinates, distance, local icon), send a manual capture request
  (500 ms cooldown), toggle auto capture/eat/gather/water, arm learn actions,
  fast travel, trigger a scene reload, view capture history and export CSV.

## Traffic-derived session key and creature size stars

- The packet XOR uses a per-session 4096-byte key K0 delivered by the server in
  the cmd `102` (`0x0066`) message, field 25 (base64). A fixed bootstrap key K1
  (`server/data/xor-bootstrap-key.bin`) unlocks the startup messages; the decoder
  derives K0 from traffic, uses it for all later frames and offers it to the
  relay for saving. This means a full capture / relay started before login can
  decode without reading the game process, and `--replay` can decode such a
  dump without `--key-file`. Reading the key from game memory (`read-key.ps1`)
  remains as a fallback.
- `EntityData` field 20 is the creature `sizeScale` (double). mheiris maps it
  to per-entity size stars 1-3 (`<=3` -> 1, `<=52` -> 2, `<=100` -> 3) and shows
  `sizeScale`/`sizeStar` in the web detail page and CLI `radar`.
- `cmd 5012` (`UpdateEntityDataNotify`) entity updates are merged into the live
  creature/gather tables.
- Catch requests (`0x007d` field 2) now select the tool config by creature kind:
  fish `160`, insect `236`, shore `520`; field 14 uses the fixed aux
  `(889,441,1)` accepted by the server. This follows live catches verified by
  the petit-pro project.

## Rarity, prismatic and Chinese names

- `server/data/creature-info.json` is generated offline by
  `tools/build-creature-tables.mjs` from cached migu-assistant data/icons,
  Gameta wiki pages and `yoko008/petit-pro` `resource/creatures.csv` (the
  authoritative 317-row name/colour/quality table; see `THIRD-PARTY-NOTICES.md`).
  The petit-pro table resolved all 4 previous rarity conflicts and 7 name
  variants; the old names remain in `altNames`. It maps `configId` to a
  Chinese name, English name, pinyin, icon, static `speciesRarity`
  (`white`/`green`/`purple`/`gold` or `null`) and codex habitat.
- **Prismatic (炫彩) is deliberately conservative**: it is `null` (unknown) by
  default. It becomes `true`/`false` only when:
  1. you mark it in `server/entity-overrides.local.json` (highest priority, see
     `server/entity-overrides.example.json`), or
  2. a `server/prismatic-rules.local.json` rule set has both `enabled: true` and
     `validated: true` (see `server/prismatic-rules.example.json`).
- `tools/analyze-prismatic.mjs` compares labeled prismatic vs normal samples from
  a `--dump` recording and reports whether any top-level EntityData field
  separates them. If no verified field exists yet, it says so instead of guessing.
- Auto capture and manual capture share the same filter: `skipPrismatic` defaults
  to `true` and blocks only `prismatic === true`; `unknownPrismaticPolicy`
  defaults to `catch` and can be switched to `skip`.

## Automation is opt-in (master switch)

- **Everything starts OFF on each launch**: auto capture, auto eat, auto cook,
  auto gather, auto water and scene reload (`rapid`/`refresh`) are not loaded
  enabled, even if an older `state-cache.json` saved them as on. Learned data
  (templates, recipes, bag, refresh bodies, thresholds) is still restored.
- Turn the automations on explicitly with the **Automation master switch** at
  the top of the web controls panel, or in the console:
  - `auto on` - enable auto capture / eat / cook / gather / water
  - `auto off` - disable all of them and stop scene reload
  - `auto status` - show the current switches
- `auto on` never enables scene reload: the scene is only refreshed when you
  set `reload rapid|refresh|off` yourself. `defaults` remains an explicit
  opt-in for the old standard loop (capture + eat + cook + rapid reload).

## Waiting for game login

- Live session state (scene, player position, entity count) is **not restored**
  from `state-cache.json` on startup. Until a real `5001` arrives in this
  session, the console shows `scene -` and the web radar shows a waiting banner.
- Packets only decode after the login key handshake (`cmd 102` delivers K0) and
  the world snapshot (`cmd 5001`) only comes from the server on login / scene
  sync. Keep the order: start `mheiris`, then launch the game and enter the
  planet. If mheiris is started while the game is already logged in, only a
  previously saved K0 for that same game session can decode it; otherwise
  return to the title screen and log in again (or restart the game).
- `auto on` logs a waiting hint when no session key is ready. `reload refresh`
  and `resync now` will not inject `5026` until a session key decodes real
  packets. `retcode 145` from a capture means stamina is 0: capture pauses,
  the template is not marked stale, and auto eat is triggered instead.

## Commands

Type `help` in the console. Highlights:

- `auto on|off|status` (automation master switch, all OFF by default)
- `cap on|off`, `cap gap <ms>` (500 ms floor enforced)
- `eat on|off`, `eat <pct>`, `cook on|off`, `cook reserve <n>`, `cook list`, `cook now`
- `gather on|off`, `gather learn drop|shell|plant|tree|mineral|chest|water`,
  `gather cancel`, `gather status`
- `water on|off`, `water learn`, `water status`
- `radar [radius]`, `get <guid>` (manual capture)
- `resync on|off`, `resync now`, `reload rapid|refresh|off`, `defaults`
- `travel`, `travel name <id> <label>`, `travel del <id>`, `go <id>`
- `status`, `log on|off`, `quit`

## Offline replay and tests

```
runtime\node.exe cli.js --replay logs\capture.jsonl --key-file server\keys-key1.bin
runtime\node.exe --test tests\
```

`--replay` never starts the relay, WinDivert or a browser. Tests are fully
offline: they do not launch the game, load the WinDivert driver or request UAC.

## Key reader notes

- `client/helpers/read-key.ps1` (and the resident `key-reader-service.ps1`) need an
  **Administrator** PowerShell: the game runs protected, so a non-elevated shell
  sees no modules/`GameAssembly.dll` and the old script printed `{"pid":0}`.
  It now reports `not elevated` explicitly. Normal use: just start `mheiris.cmd`
  (it self-elevates and runs the resident reader automatically).
- Good output looks like `{"pid":<pid>,"base":"0x...","flag":N,"key1":"<base64>","key2":"<base64>"}`
  with `key1`/`key2` each decoding to 4096 bytes.
- If reading game memory is blocked even as Administrator, start mheiris before
  logging into the game: the decoder derives the session key K0 from the cmd 102
  (0x0066) key-delivery message using the built-in bootstrap key.

## Requirements

- Windows 10 or 11, 64-bit
- Petit Planet installed and able to log in
- Administrator at each start
- Node.js **not** required when `runtime\node.exe` is present

## The folder

| Path | Purpose |
| --- | --- |
| `mheiris.cmd` | Start (self-elevates) |
| `Stop-mheiris.cmd` | Stop everything |
| `Troubleshoot-mheiris.cmd` | Build and redact a support report in `logs` |
| `START-HERE.html` | Illustrated guide, works offline |
| `README.txt` | Short command reference |
| `THIRD-PARTY-NOTICES.md` | Third-party data/software credits |
| `cli.js` | Main program |
| `client-config.json` | Game process name, port, token (git-ignored) |
| `server\src\web-radar.js` | Local web radar HTTP backend |
| `server\web\` | Local web radar page (`index.html`, `app.js`, `style.css`, icons) |
| `server\data\creature-info.json` | Generated Chinese names / static rarity / icons / codex |
| `server\state-cache.json` | Created while running; everything it learned |
| `server\entity-overrides.local.json` | Optional manual creature/rarity overrides |
| `server\prismatic-rules.local.json` | Optional validated prismatic field rules |
| `tools\` | Offline table generator and prismatic analysis tool |
| `tests\` | Offline `node --test` suite |
| `runtime\node.exe` | Bundled Node runtime (see `runtime\README.md`) |

Delete `server\state-cache.json` to reset to a fresh profile.

## Privacy

The relay, the capture proxy, the decoder and the web radar all run on
`127.0.0.1`. No game file is modified and nothing is installed into the game
folder. One 4096-byte decryption table is read from the running game per
connection so packets can be unscrambled; it never leaves your PC. The support
report passes through `server/src/redact.js` before it is written, removing
tokens, keys, UIDs, player names and user profile paths.

## Credits

Packet capture uses [WinDivert](https://github.com/basil00/WinDivert) 2.2.2;
its license is included in `client\helpers\windivert\LICENSE`.
Chinese name/rarity data and icons reference
[migu-assistant](https://github.com/frigidluck/migu-assistant) (MIT) and Gameta
wiki pages; see `THIRD-PARTY-NOTICES.md` for details.

## Disclaimer

This is an unofficial, fan-made tool. It only sends the same requests the game
itself sends, at a deliberately limited rate, and never edits the game. Any tool
that automates play may conflict with the game's rules, so use it at your own
risk.
