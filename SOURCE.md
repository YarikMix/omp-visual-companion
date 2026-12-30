# Sources and licenses

This project is MIT licensed — see LICENSE

Design and adapted transport/security scenarios: [YarikMix/omp-superpowers](https://github.com/YarikMix/omp-superpowers/tree/347d77b1554f145b2fe9ba769930807742bea368), MIT, Copyright (c) 2025 Jesse Vincent
The upstream notice is preserved in LICENSE
No upstream Git history, user profile or separate server is included

## Installed dependencies

Dependencies are installed from the public npm registry at exact versions recorded in package.json and bun.lock
Their original license notices remain in their installed package directories and must accompany redistributed browser or WASM assets

| Package | Version | License |
| --- | --- | --- |
| @oh-my-pi/pi-tui | 19.8.14 | MIT |
| marked | 18.4.4 | MIT |
| mermaid | 11.17.2 | MIT |
| quickjs-emscripten-core | 0.32.0 | MIT |
| @jitl/quickjs-ffi-types | 0.32.0 | MIT |
| @jitl/quickjs-wasmfile-release-sync | 0.32.0 | MIT, includes QuickJS notices |
| dompurify | 3.5.2 | MPL-2.0 OR Apache-2.0 |
| parse5 | 8.1.1 | MIT |
| @oh-my-pi/pi-coding-agent (development types) | 19.8.14 | MIT |
| @types/bun (development) | 1.5.0 | MIT |
| @playwright/test (development) | 1.66.1 | Apache-2.0 |
| typescript (development) | 5.9.3 | Apache-2.0 |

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

## Runtime redistribution

The Git package includes the trusted src and web modules, without node_modules, private material or generated bundles
OMP installs the exact declared runtime dependencies from the public registry
The plugin reads only its fixed browser registry, not arbitrary dependency files or local paths
Runtime browsers load no CDN assets

Browser distribution files are served unchanged except for the one fixed QuickJS FFI bare-specifier rewrite to the registered local module
The package versions and relative file layouts are pinned and checked from the installed Git snapshot
Keep these original notices with any redistributed copy of the corresponding assets:

| Assets | Installed notices |
| --- | --- |
| mermaid/dist/mermaid.min.js | mermaid/LICENSE and the bundled license comments for its included dependencies |
| dompurify/dist/purify.min.js and purify.es.mjs | dompurify/LICENSE and dompurify/LICENSE-MPL, including Copyright (c) 2015-present Cure53 and other contributors |
| quickjs-emscripten-core/dist/module-ES6BEMUI.mjs and chunk-V2S4ZYJR.mjs | quickjs-emscripten-core/LICENSE |
| @jitl/quickjs-ffi-types/dist/index.mjs | @jitl/quickjs-ffi-types/LICENSE |
| @jitl/quickjs-wasmfile-release-sync/dist/ffi.mjs, emscripten-module.browser.mjs and emscripten-module.wasm | @jitl/quickjs-wasmfile-release-sync/LICENSE, including QuickJS Copyright (c) 2017-2021 Fabrice Bellard and Charlie Gordon |

QuickJS Emscripten wrapper notices credit JustJake and contributors, see the original installed LICENSE files for exact wording
DOMPurify offers MPL-2.0 or Apache-2.0; no sanitizer source is modified
Bun retains dependency license files during installation and the acceptance test verifies the required notices are present

## Extension boundary

The main-agent-only entry point registers /diagram and exactly four visual tools: visual_show, visual_compare, visual_events and visual_close
The built-in ask belongs to OMP, not the plugin
Agents must verify ask and all four tools before offering any preview; incomplete availability means chat only, with no older-version adapters or fallback
Use visual_show for a single layout and visual_compare for two to eight independent HTML variants; the shell owns comparison selection and controls
Safe local CSS variables, repeat and minmax are supported without allowing URL substitution or external loads, with local filtering counts
Screen limits are 1 MiB total source HTML, 8 MiB decoded shared assets, 16 MiB normalized comparison markup and 16 KiB feedback
History retains at most 20 screens and 32 MiB snapshots without running archived scripts
Comparison feedback contains one external variant choice or none, never implementation authorization
No listener or browser is started by loading the extension
Session-local modes do not change user configuration
Brainstorming requires trusted UI consent and never grants implementation permission
