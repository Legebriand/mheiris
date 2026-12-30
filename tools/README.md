# tools/

Offline helper scripts. None of them contacts the network at runtime.

## build-creature-tables.mjs

Rebuilds `server/data/creature-info.json` and copies creature icons into
`server/web/icons/creatures/` from the cached source data under
`tools/source-cache/`:

```
runtime\node.exe tools\build-creature-tables.mjs
```

- Bridge A: exact pinyin token in the icon filename (e.g.
  `41001_Cre_3fish_sansejinli_s.png` -> `sansejinli`) matched against
  `migu/codex.json` / `id2cn.json`.
- Bridge B: `slugify(entity-cfg English name)` matched against Gameta list pages
  (`fname` + `ftile q-*` rarity class).
- Conflicts are reported in `server/data/creature-info-build-report.json`; when
  two sources disagree on rarity the entry is stored as `speciesRarity: null`
  rather than guessing.

## analyze-prismatic.mjs

Offline analysis of a `relay --dump` JSONL recording plus a labels JSON file
(creature guid -> true/false for prismatic):

```
runtime\node.exe tools\analyze-prismatic.mjs --dump logs\capture.jsonl --labels labels.json --key-file server\keys-key1.bin
```

It collects raw top-level EntityData fields through the decoder, excludes
identity/location fields (1-4), and reports whether any field is constant within
each class and separates labeled prismatic creatures from normal creatures of
the same configId. It never enables a rule automatically; with `--write-rule` it
writes `server/prismatic-rules.local.json` only after a candidate field is found.

## petit-pro data

`source-cache/petit-pro/creatures.csv` (copied from yoko008/petit-pro
`resource/creatures.csv`) is read by `build-creature-tables.mjs` as the
authoritative overlay for the 317 fish/insect/shore creatures: Chinese name,
English name, static rarity colour and `qualityRank`/`rarity` label. Conflicts
resolved by this table are recorded in the build report; names that changed are
kept in `altNames`.

## source-cache/

Cached downloads used only for regenerating the static table (git-ignored).
