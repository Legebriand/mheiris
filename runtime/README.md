# Runtime binaries

This folder holds a private copy of the Node.js runtime (`node.exe`) so the tool
works on a PC with nothing installed. It is committed to the repository, so a
fresh clone is ready to double-click.

`mheiris.cmd` looks for `runtime\node.exe` first, then falls back to a `node`
already on the system PATH.

If you remove `node.exe` to keep the repository small, download the Node.js
Windows x64 zip instead and copy `node.exe` from its root into this folder:

    https://nodejs.org/dist/v22.15.0/node-v22.15.0-win-x64.zip

Any recent Node 22 LTS or newer release works.
