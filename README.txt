mheiris - quick reference
=========================

New here? Open START-HERE.html first. It has pictures of the screen and a
troubleshooting section. This file is the short version.


START
-----
Double-click  mheiris.cmd  and click "Yes" on the Windows prompt.

The prompt is needed because reading game traffic requires the capture driver
to run elevated. There is nothing to install and nothing to sign into.

Run it before or after the game. If the game was already logged in, change
scene once so a fresh scene packet is seen.


STOP
----
Close the console window, press Ctrl+C, type  quit , or double-click
Stop-mheiris.cmd.


WHAT IT DOES
------------
  auto capture   catches creatures as they appear (never faster than 500ms)
  auto eat       eats a meal before stamina runs out (default: below 15%)
  auto cook      keeps your learned dish stocked, prefers Catch of the Day
  scene reload   refreshes an empty scene so new creatures appear
  fast travel    replays a travel point the game itself has used

Everything is learned from your own game traffic. Auto capture works
immediately with a generic request that is replaced by your first real catch.
Auto cook and auto eat each need one normal in-game action once.

  web radar      local 127.0.0.1 page: 2D map, Chinese names, static rarity,
                 icons, manual capture, controls, history + CSV, zh/EN switch
  auto gather    picks drops, chops trees, harvests plants (after learning)
  auto water     waters dry flowers in range (after learning)
  prismatic      shown as yes/no only when manually marked or a validated
                 rule is enabled; unknown is never guessed; skipped by default


THE STANDARD SETUP (the default)
--------------------------------
  capture  ON, at least 500ms between catches (enforced, cannot be lowered)
  reload   rapid (fast same-scene refresh) once the scene is cleared
  eat      ON, below 15% stamina
  cook     ON, keeps 3 portions, prefers Catch of the Day

Type  defaults  at any time to restore exactly this.


KEY / NEW PROTOCOL NOTES
------------------------
  * The packet XOR key K0 is delivered by the server in cmd 0x0066 (field 25,
    base64 4096 bytes). A fixed bootstrap key K1 in server\data\xor-bootstrap-key.bin
    unlocks startup; mheiris derives K0 from traffic automatically, so a full
    capture started before login decodes without reading game memory.
  * EntityData field 20 is sizeScale; it maps to 1-3 size stars (<=3/<=52/<=100).
  * cmd 5012 entity updates are applied to the live creature table.
  * Catch request f2 selects the tool by kind: fish 160, insect 236, shore 520;
    f14 aux is fixed (889,441,1) as verified by the petit-pro project.

THE SCREEN
----------
Four lines redraw in place above the prompt:

    mheiris 0m42s   scene 10000040   creatures 12   bag 117
    ------------------------------------------------------
      capture  ON   84 caught   2 missed   130ms apart
      cook     ON   Catch of the Day Soup  2 in bag (keep 3)  will cook
      eat      ON   #########------- 18/40   eats at 6   4 food
      reload   ON   6 reloaded

Events (catches, cooks, meals, reloads) scroll up above the panel with a
timestamp, so nothing is lost.


COMMANDS
--------
  auto on|off|status   master automation switch (all automation is OFF by default)
                       auto on enables capture/eat/cook/gather/water; scene reload
                       is a separate switch: reload rapid|refresh|off
  help                 the grouped command list
  status               detailed read-out plus the panel

  cap on|off           catch creatures as they appear
  cap gap <ms>         gap between catches (500ms minimum, enforced)

  eat on|off           eat automatically
  eat <pct>            eat when stamina drops below this percent (1-90)

  cook on|off          keep dishes stocked automatically
  cook reserve <n>     keep n portions of each dish (default 3)
  cook list            learned recipes, portions, ingredients
  cook now             cook one batch immediately

  resync on|off        reload an empty scene to bring creatures back
  resync now           reload the scene once
  travel               list fast travel points
  go <id>              travel to a point

  defaults             restore the standard setup
  reload rapid|refresh|off   choose how the scene refreshes
  log on|off           print every event as it happens
  quit                 stop everything


TEACH IT ONCE
-------------
Each of these is learned from one normal action, then remembered:

  auto capture   catch one creature by hand, if the panel says PAUSED
  auto eat       eat one food item by hand
  auto cook      cook your usual dish by hand once

Settings and everything learned are saved in  server\state-cache.json .
Delete that file to start fresh.


OPTIONS (optional)
------------------
Extra arguments for mheiris.cmd, for example:

  mheiris.cmd --game PetitPlanet --port 9443 --udp-port 40000

  --game <name>      game process name (default PetitPlanet)
  --port <n>         relay port (default 9443)
  --udp-port <n>     relay egress port, must stay in 40000-40099
  --dump <file>      record forwarded packets as JSONL (analysis)
  --verbose, -v      log every frame
  --relay-only       relay only, no game capture (no admin needed)
  --no-prompt        status lines only, no interactive prompt


FILES
-----
  mheiris.cmd              start
  Stop-mheiris.cmd         stop
  Troubleshoot-mheiris.cmd build a support report
  START-HERE.html          the illustrated guide
  client-config.json       game process name and port
  server\state-cache.json  learned data and settings (delete to reset)
  logs\last-run.txt        plain-text log of the last session
  runtime\node.exe         bundled Node runtime


IF SOMETHING LOOKS WRONG
------------------------
  panel never fills in       game not logged in yet, or not elevated;
                             change scene once
  capture PAUSED             catch one creature by hand
  stamina unknown            stamina arrives with play
  reload paused              scene kept coming back empty; travel somewhere
                             with creatures, or type  resync on
  0 creatures                normal on your home island
  port in use                start again (it stops old copies), or run
                             Stop-mheiris.cmd first

Still stuck: run Troubleshoot-mheiris.cmd and share logs\mheiris-report.txt.
That report has no player name, account ID or game data in it.

NOTE: every automation (capture / eat / cook / gather / water / reload) starts OFF
on each launch. Use 'auto on' or the web radar's master checkbox to enable it.


WAITING FOR GAME LOGIN
------------------------
  Live scene / player position are not restored from cache on startup; the
  panel shows "scene -" and a "waiting for game login" hint until real packets
  decode with the current session key. Start mheiris first, then launch the
  game and enter the planet. auto on never enables scene reload; reload
  refresh/resync wait until a session key is ready.
