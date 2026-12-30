# Gizmon beta

The npm CLI requires Node.js 24 LTS. Open a terminal in your intended working folder and run `npx gizmon@beta` once the npm beta is published. It installs pinned voice dependencies and the prebuilt empty-Stack runtime; no Gizmon install lifecycle hook runs. Native Claude Code installation and sign-in are explicit interactive choices. Voice model setup is separate and asks for consent. Data is stored at `~/.gizmon-beta/stack.db`, not in npm cache or node_modules. Mac is experimental.

Install Node.js 24 LTS and the official native Claude Code CLI. Sign into Claude with your own account. Verify `claude --version` and `node --version`. If Windows only finds an npm shim for Claude, set `GIZMON_CLAUDE_BIN` to the full path of the native `claude.exe`.

## Set up chat and dictation

Extract the archive to a permanent folder you own. Open a terminal in the extracted `gizmon` folder.

- If your ZIP name ends in `-x64-full.zip`, the locked local speech engine is included. No npm setup is required.
- For a standard beta ZIP, install npm with Node.js 24 and run the locked setup once before launching:

    npm ci --omit=dev --ignore-scripts --no-audit --no-fund

Launch with `.\packaging\gizmon.cmd` on Windows PowerShell or `./packaging/gizmon` on Linux. On Linux run `chmod +x packaging/gizmon` if your extractor did not preserve its executable bit. Reopen using the same launcher; no reinstall is needed.

Gizmon accesses the microphone only while dictating; dictated text appears in the chat or reply composer for review before you send. An existing verified speech model is reused. If there is no valid local model, Dictate asks before a one-time ~740 MB download. No model is bundled and no text-to-speech playback is implemented. Windows voice requires Microsoft Visual C++ Redistributable 14.40+; see `docs/local-voice.md` for details.

## Put the launcher on PATH (optional)

On Linux add the absolute path of the extracted packaging directory to PATH in your shell profile. In your current shell run:

    export PATH="$PWD/packaging:$PATH"

On Windows add the absolute packaging directory to your user Path in Environment Variables, then open a new terminal. For the current PowerShell session:

    $env:Path = (Resolve-Path packaging).Path + ";" + $env:Path

Run `gizmon` from any folder. The standalone beta uses its own installation directory as the chat working directory; the folder you launch from does not select a project. A browser opens on a private loopback port. Use Quit in the browser to stop the app. Reopen with the same command. Each user's Stack is stored in .gizmon-beta/stack.db under their home directory. A new installation starts empty. No archived UI versions are distributed. Chat can invoke local tools with your account's permissions.

For browser screenshot capture, install agent-browser and its browser separately. Set GIZMON_AGENT_BROWSER_CLI to the absolute path of its bin/agent-browser.js if it is outside the standard global installation.

The root LICENSE covers Gizmon-owned code. Preserve host/ORCA-LICENSE.txt. The optional transcribe-cpp runtime retains the licenses shipped with its npm packages. Optional voice model installation is separate. See docs/local-voice.md for NVIDIA Parakeet CC BY 4.0, the GGUF conversion and upstream credits. Claude Code is installed separately.

Maintainers build both archives from the same Git commit using Python 3 and Node.js 24:

    python3 packaging/build.py FULL_40_CHARACTER_SHA OUTPUT_DIRECTORY

To produce a full archive with the speech engine included, execute the second step on a native Windows x64 or Linux x64 build host using its matching ZIP:

    python3 packaging/bundle-voice.py PATH_TO_MATCHING_BASE_ZIP OUTPUT_DIRECTORY

The second step uses npm's pinned lockfile, includes the matching native engine and FFI packages with their license files, and never ships a speech model. Run only against a verified base ZIP. The sidecar SHA-256 covers the full archive; SOURCE.json records the included versions and npm integrity metadata.

Verify the archive against SHA256SUMS before extracting. SOURCE.json identifies the commit, lockfile and embedded data selection.
