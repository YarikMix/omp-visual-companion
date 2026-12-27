# Sources and licenses

This project is MIT licensed — see LICENSE

Design origin: [YarikMix/omp-superpowers](https://github.com/YarikMix/omp-superpowers/tree/347d77b1554f145b2fe9ba769930807742bea368), MIT, copyright YarikMix
No implementation files or Git history from that project are included in this task

## Installed dependencies

Dependencies are installed from the public npm registry at exact versions recorded in package.json and bun.lock
Their original license notices remain in their installed package directories and must accompany redistributed browser or WASM assets

| Package | Version | License |
| --- | --- | --- |
| @oh-my-pi/pi-tui | 19.8.14 | MIT |
| marked | 18.4.4 | MIT |
| mermaid | 11.17.2 | MIT |
| quickjs-emscripten | 0.32.0 | MIT |
| dompurify | 3.5.2 | MPL-2.0 OR Apache-2.0 |
| parse5 | 8.1.1 | MIT |
| @oh-my-pi/pi-coding-agent (development types) | 19.8.14 | MIT |
| @types/bun (development) | 1.5.0 | MIT |
| @playwright/test (development) | 1.66.1 | Apache-2.0 |

Install with Bun 1.4.4 or later using the committed lockfile
The plugin defines no build, install or postinstall scripts
Mermaid browser distribution files and QuickJS WASM assets ship in the installed dependencies — no user build is required
Playwright is development-only and is not needed at runtime

## Terminal width contract

The pinned public API is @oh-my-pi/pi-tui/text/markdown/mermaid and @oh-my-pi/pi-tui/text/width
mermaidRows returns the selected layout before row truncation, trying alternate flowchart directions just as OMP does
visibleWidth measures terminal cells, not JavaScript string length
Pass the available Markdown content columns, after host padding, not the outer window width
Unknown, fractional or nonpositive widths and diagrams the terminal renderer cannot parse return undefined
In smart mode this does not open automatically — show the exported measurementHint and allow /diagram

The regression example comes from public [OMP issue #24618](https://github.com/can1357/oh-my-pi/issues/24618)

## Extension boundary

The entry point currently tracks session-local modes and excludes subagent contexts
parseDiagramCommand distinguishes explicit opening from exact mode changes
Channel opening and complete command/tool registration are integrated separately — the initial entry point does not claim to open a panel
