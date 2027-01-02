# Gizmon

Gizmon is a local Claude Code workspace for connected thinking, with separate chat, question Stack, relationships, local dictation, and screenshot evidence.

## Install and run

Open a terminal in your intended working folder. With Node.js 24 LTS already installed, run `npx gizmon@beta` (once the npm beta is published). Gizmon checks for native Claude Code and, if missing, offers the official installation and sign-in steps. The `gizmon --doctor` command checks the installed native voice engine without downloading a model or sending a Claude request. Windows x64 and Linux x64 are supported; native macOS remains experimental pending authenticated acceptance. If Node is not installed, use the guided full ZIP instead.

Download the beta for Windows or Linux from https://github.com/chisgit/Gizmon-OSS/releases. For source use Node.js 24 (https://nodejs.org/en/download) and the official native Claude Code CLI (https://code.claude.com/docs/en/setup). Sign in with your own Claude account; check `claude --version` and `node --version`.

For packaged installs, follow [the installation guide](packaging/README.md). For a source checkout run:

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm start
```

Use the loopback URL that opens in your browser; Quit closes Gizmon. New installs have an empty Stack. **Security: local Claude uses `bypassPermissions`, with no per-command approval prompt.** Claude can read/write files and execute commands with your account permissions. Use trusted prompts and an isolated, non-sensitive working folder. Do not share credentials, logs, or your Stack. Voice is dictation only; no speech playback. Local model downloads require consent. Mac support is experimental and not release-verified. See the [voice guide](docs/local-voice.md) for requirements and attribution.

On Windows, Gizmon opens in your browser and its Node process runs without an additional console. Use Quit in Gizmon to stop; launch errors are recorded under `.gizmon-beta/launch-*`.

## Contribute

Run `npm test` and `npm run lint` before submitting a pull request. Open an issue in this public repository with reproduction steps, OS, version, expected and actual behavior. Include screenshots/logs only after removing sensitive information. Owner reviews all merges.

## License

MIT for Gizmon-owned code. Preserve [Orca's license](host/ORCA-LICENSE.txt); optional speech dependencies retain their licenses; model attribution in the voice guide. Claude Code is installed separately.
