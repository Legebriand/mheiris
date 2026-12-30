# Third-party notices

mheiris is built on the original open-source project by
[goodbyeandgoodriddance/mheiris](https://github.com/goodbyeandgoodriddance/mheiris).
This local edition adds reliability fixes, a local-only web radar and richer
creature metadata. The following third-party sources are used or referenced.

## migu-assistant (MIT License)

- Project: <https://github.com/frigidluck/migu-assistant>
- License: MIT (as stated in its README).
- Used offline to generate `server/data/creature-info.json` and to copy local
  creature icons into `server/web/icons/creatures/`:
  - `codex.json`, `rarities.json`, `id2cn.json`, `id2area.json` (species names,
    static rarity, pinyin keys, habitat codex data)
  - `icons/Texture2D/*.png` (creature icons)
- The icon images are game assets belonging to the game's rights holders. They
  are kept locally for personal reference and identification only; they are not
  redistributed separately and no ownership is claimed.
- The downloaded copy lives under `tools/source-cache/` which is git-ignored.
  `tools/build-creature-tables.mjs` rebuilds the generated table offline.

## Gameta (gameta.gg) public wiki pages

- Pages: `https://gameta.gg/petit-planet/zh-hans/fish/`, `bugs/`, `shore-creatures/`
- Used only to cross-validate Chinese species names and rarity classes while
  building `creature-info.json`. No affiliation with or endorsement by Gameta is
  implied. Cached HTML lives under `tools/source-cache/gameta/` (git-ignored).

## WinDivert 2.2.2

- Project: <https://github.com/basil00/WinDivert>
- Used unchanged for packet capture. Its license is included at
  `client/helpers/windivert/LICENSE`.

## Node.js runtime

- Bundled `runtime/node.exe` is the Node.js runtime (MIT License). See
  `runtime/README.md` for how to replace it.

## Reference-only projects

- `Sonder9999/better-petit-planet` and `mywen35-beep/XXB` were reviewed for
  general UX/risk-disclaimer ideas only; no code or data from them is included.
- `HOW-TO-USE-zh.md` (the cloud Iris radar instructions) was used as a feature
  reference for the local web radar; this project has no cloud component.

## yoko008/petit-pro

- Project: <https://github.com/yoko008/petit-pro>
- The repository ships no LICENSE file. It was used as a reference for the
  Android/PC protocol findings and its factual data was copied with attribution:
  - `work/net/xor_key_25755_slot1.bin` -> `server/data/xor-bootstrap-key.bin`
    (fixed bootstrap key K1 used to derive the per-session key K0 from the
    server key-delivery message).
  - `resource/creatures.csv` -> cached under `tools/source-cache/petit-pro/`
    and used by `tools/build-creature-tables.mjs` for species names and static
    rarity/quality rank. That table was compiled by petit-pro from public sites
    (Tooltip.GG, GameNavi) and game UI data.
- Protocol facts adopted: KCP frame header layout, K1->K0 derivation from cmd
  102 field 25, EntityData field 20 = sizeScale (1-3 size stars via
  BScaleStarCfg thresholds <=3/<=52/<=100), and catch request 0x007d f2 tool
  configs (fish 160 / insect 236 / shore 520) with fixed f14 aux (889,441,1).
- No petit-pro source files were copied into this project; the Node.js
  implementation here was written for mheiris.
