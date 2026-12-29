# mheiris

A quiet local companion for **Petit Planet**. It reads the network traffic your
own game already sends, understands it, and can handle the repetitive parts of
play: catching creatures, eating before stamina runs out, cooking your usual
dish, and reloading an empty scene.

Everything runs on your own PC. Nothing is uploaded, and there is no account to
create.

**[Read the guide](START-HERE.html)** &middot; open it in any browser.

---

## Quick start

1. Keep the whole folder together somewhere normal, such as `Documents\mheiris`.
2. Double-click **`mheiris.cmd`** and click **Yes** on the Windows prompt.
3. Start Petit Planet and log in. If the game was already running, change scene once.
4. Watch the panel fill in. Type `help` for commands.

To stop: close the window, press <kbd>Ctrl</kbd>+<kbd>C</kbd>, type `quit`, or
run **`Stop-mheiris.cmd`**.

Windows asks for Administrator each start because reading game packets needs the
capture driver. That is expected.

## What it does

| Feature | Behaviour |
| --- | --- |
| Auto capture | Catches creatures as they appear, never faster than 500 ms apart |
| Auto eat | Eats a meal when stamina drops below a set percentage (default 15%) |
| Auto cook | Keeps a learned dish stocked, preferring Catch of the Day |
| Scene reload | Refreshes an empty scene so new creatures appear |
| Fast travel | Replays a travel point the game itself has used |

Learning happens from your own traffic. Auto capture works immediately with a
generic request that your first real catch replaces. Auto cook and auto eat each
need one normal in-game action once.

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
| `Troubleshoot-mheiris.cmd` | Build a support report in `logs` |
| `START-HERE.html` | Illustrated guide, works offline |
| `README.txt` | Short command reference |
| `cli.js` | Main program |
| `client-config.json` | Game process name and port |
| `server\state-cache.json` | Created while running; everything it learned |
| `runtime\node.exe` | Bundled Node runtime (see `runtime\README.md`) |

Delete `server\state-cache.json` to reset to a fresh profile.

## Privacy

The relay, the capture proxy and the decoder all run on `127.0.0.1`. No game
file is modified and nothing is installed into the game folder. One 4096-byte
decryption table is read from the running game per connection so packets can be
unscrambled; it never leaves your PC. `Troubleshoot-mheiris.cmd` produces a
report with no player name, account ID or game data in it.

## Credits

Packet capture uses [WinDivert](https://github.com/basil00/WinDivert) 2.2.2;
its license is included in `client\helpers\windivert\LICENSE`.

## Disclaimer

This is an unofficial, fan-made tool. It only sends the same requests the game
itself sends, at a deliberately limited rate, and never edits the game. Any tool
that automates play may conflict with the game's rules, so use it at your own
risk.
