# OMP Visual Companion

Local Mermaid diagram history and isolated interactive HTML previews for OMP 19.8.14
One plugin, no Superpowers dependency, no network beyond loopback after installation

## Install

Requires OMP 19.8.14 and Bun 1.4.4 or newer
Install a reviewed release using its complete 40-character Git commit SHA, not a moving branch
Replace `<sha>` below with that release SHA

```sh
omp plugin install 'github:YarikMix/omp-visual-companion#<sha>'
```

Dependencies resolve from https://registry.npmjs.org during installation
No build, install hook, API key or browser download is needed for normal use
No manual profile configuration edits are required
Restart OMP after installation
Use a disposable OMP profile first when evaluating an unfamiliar revision

## Diagrams

Ask the main assistant for a fenced `mermaid` diagram, then use `/diagram` to open the complete graph

````text
```mermaid
flowchart LR
  A[Idea] --> B[Review] --> C[Decision]
```
````

- `/diagram auto` — local default, show newly completed diagrams automatically
- `/diagram manual` — only open when explicitly requested
- `/diagram smart` — open automatically only when a reliable terminal width measurement proves overflow
- `/diagram` — open the current branch history and resume after closing its panel

OMP 19.8.14 does not expose a reliable content-width measurement here, so smart mode offers `/diagram` instead of guessing
Modes affect only the current session, not persistent settings
The viewer has history navigation, fit, zoom and pan, including keyboard controls
Reading an older diagram preserves its view when a new one arrives
Branch changes replace history, reset clears it, subagent output is ignored

In a normal terminal the private OMP widget provides a clickable localhost link
The plugin never launches the system browser or controls the desktop
In Orca it uses only the supported CLI and the originating terminal/workspace IDs, without requesting focus
If ownership or readiness cannot be confirmed it falls back to the private link rather than opening another panel
Diagrams and Brainstorming are independent tabs
If a second tab cannot be added without activating it, diagrams wait for explicit `/diagram` instead of replacing the mockup

### SSH

SSH defaults to manual and never opens a local application automatically
Run `/diagram`, then follow the private widget's exact port-forward instruction on your local machine
Use the same loopback port on both sides and keep the tunnel private
Do not expose the listener with a public bind address
Open the widget link only after forwarding is active

## Interactive previews

The plugin registers exactly four visual tools: `visual_show`, `visual_compare`, `visual_events` and `visual_close`
The host provides `ask`, not this plugin
Before offering any preview, an autonomous agent must verify `ask` and all four visual tools are available, even for one layout
If any is missing, remain in chat without offering or invoking a preview, with no legacy fallback
Use `visual_show` for one layout and `visual_compare` for two to eight independent layouts
Never pack alternatives, comparison controls or variant-selection buttons into one `visual_show` page
Use the host's built-in `ask` for discussion and explicit decisions; a visual selection is only feedback
The first HTML preview requires a trusted user confirmation in OMP, even without another plugin
Declining keeps the conversation in chat and does not repeatedly prompt
In Orca, closing the preview panel ends that discussion's display without declining future previews
Updates cannot reopen a closed panel or prompt automatically
A fresh trusted built-in `ask` confirmation starts a new discussion; its first `visual_show` or `visual_compare` reopens the panel without another question
The same confirmation while the panel is open reuses its tab with a fresh screen and no previous selection
Declining or cancelling a confirmation still blocks previews in that context, including after `visual_close` or another offer
Auto diagram mode is not permission to show HTML
Selections are feedback, never approval to implement or execute commands

Example `visual_show` arguments:

```json
{
  "title": "Catalog preview",
  "html": "<h1>Astra catalog</h1><button id='add'>Add product</button>"
}
```

Three independent layouts with `visual_compare`:

```json
{
  "title": "Catalog layouts",
  "variants": [
    { "id": "compact", "title": "Compact", "html": "<h1>Compact catalog</h1><p>Dense product rows</p>" },
    { "id": "balanced", "title": "Balanced", "html": "<h1>Balanced catalog</h1><p>Medium product cards</p>" },
    { "id": "spacious", "title": "Spacious", "html": "<h1>Spacious catalog</h1><p>Large product cards</p>" }
  ]
}
```

Each variant has a unique stable `id`, a nonempty `title` and its own `html`
The plugin supplies equal-width columns, named slot switches, one left pin, solo view and external Choose/Clear buttons
At least two columns remain side by side on narrow panels, with other variants available by name
Only the external buttons vote for a variant; interaction inside a comparison never votes
Fit is the comparison default, 100% is the single-preview default, and manual 50/75/100/125/150% scale survives view changes
Fit measures fixed-width content without scaling the controls
Document scrolling is synchronized by default by normalized position, ignores short pages and can be disabled for independent positions
Solo scrolling does not replace saved comparison positions
Fullscreen requires the user's button action; if the host denies it, the viewer reports that limitation and expands inside the available panel
Use the visible exit button or Escape to return
History is read only and does not rerun scripts

Minimal isolated JavaScript:

```html
<output id="count">0</output>
<button id="next">Increment</button>
<script>
let count = 0;
ui.on('next', 'click', () => {
  ui.text('count', ++count);
  ui.choice('incremented');
});
</script>
```

The VM exposes `ui.on`, `ui.text`, `ui.value`, `ui.toggle`, `ui.choice`, local timers and ordinary JavaScript computation
Supported events are click, input, change and keydown on declared element IDs
There is no real DOM, fetch, filesystem, browser window, host runtime or OMP API inside the VM
For single-preview selection use `data-choice` without `onclick`, or explicit `ui.choice` inside the VM
Unsupported operations produce local diagnostics with no fallback to privileged execution
External URLs and navigation are blocked
Use named base64 `assets` and `asset:name` markup for local resources, never file paths

Safe CSS includes `repeat`, `minmax`, and local custom properties containing colors, dimensions or numbers with safe `var` fallbacks
URL-bearing variables, imports, arbitrary functions and remote fonts or resources are rejected
A local nonblocking summary reports filtered declaration counts without echoing their values
Limits include 1 MiB total UTF-8 HTML per screen, 8 MiB decoded shared assets, 16 MiB normalized comparison markup, 16 KiB feedback events and history of at most 20 screens / 32 MiB snapshots
Each variant owns a terminable Worker and VM, with at most eight live comparison VMs, 32 MiB heap, 256 KiB stack and 500 ms per execution turn per VM
Titles are nonempty and at most 256 JavaScript characters; comparisons accept two through eight variants
Replacements and branch changes invalidate old events and delayed updates
History displays saved state rather than re-running old scripts
`visual_events` requires the issued current `screenId`; `{event:null}` means no feedback, and `selectedChoices:[]` means the user cleared it
For a comparison, feedback contains exactly one variant id or none, for example `{event:{screenId,selectedChoices:["spacious"]}}`
Exact repeated calls retain the active screen and selection; changing the ordered variants or their content creates a new screen and clears feedback
`visual_close` ends only Brainstorming, clears resources and revokes consent, preserving Mermaid history
Reset, switching sessions, shutdown or four hours of inactivity revoke listener access

## Security and diagnostics

The server binds a random loopback port and checks Host, Origin, channel authorization and current-screen identity
Launch links are single-use, expire after 60 seconds and lose their fragment before content loads
When passed to the local Orca CLI, the initial fragment can be briefly visible to local process-list observers until consumption or expiry
Never share or log these links, cookies or browser storage
Links appear only in the private UI, not model tool results or saved conversation messages
This is local isolation, not protection from a compromised operating system or trusted host plugin

If no panel appears, use `/diagram`, inspect the private widget and check that Orca's CLI belongs to the originating terminal
Expired launch links need a fresh explicit opening action
If HTML was declined or interactive confirmation is unavailable, continue in chat
VM diagnostics indicate unsupported operations or resource limits; simplify the preview, never relax sandbox policies
Do not paste private launch links into bug reports
Report OMP/Bun versions, plugin SHA and the public diagnostic text with sensitive content removed

## Remove or roll back

```sh
omp plugin uninstall @yarikmix/omp-visual-companion
```

Restart OMP to release the old session and listener
To roll back, install a previously reviewed full SHA with the same install command and restart
Do not remove or rewrite unrelated profile settings

## Development and licenses

```sh
npm_config_registry=https://registry.npmjs.org bun install --frozen-lockfile --ignore-scripts
bunx --no-install playwright install chromium --only-shell
cache_dir="$(mktemp -d)"
export PUBLIC_NPM_CACHE_ARCHIVE="$cache_dir/public-cache.tar"
bun pm cache pack "$PUBLIC_NPM_CACHE_ARCHIVE"
bun test tests/install.test.ts tests/integration.test.ts tests/public.test.ts
bun run check:plugin
rm -rf "$cache_dir"
unset PUBLIC_NPM_CACHE_ARCHIVE
```

Tests pack the actual delivery files, install an index-free disposable Git SHA with pinned OMP in a temporary profile, and exercise real tools and the local renderer/Worker/WASM in headless Chromium
They never borrow a user browser or production profile
The optional public cache archive contains only dependencies selected by the committed lockfile, never npm credentials or profile configuration
Tests unpack it into a unique temporary cache, retaining a real Git installation rather than linking the checkout
Set OMP_BINARY to a pinned standalone executable to test that host variant, otherwise the installed OMP CLI is used
To save synthetic browser acceptance screenshots without launch tokens or address bars, set `VISUAL_COMPARE_SCREENSHOTS` to a temporary output directory and run `bun test tests/comparison.browser.test.ts tests/brainstorming.browser.test.ts`
Screens include narrow and wide comparisons, solo, fixed-width fit, expanded view and the single Astra catalog in light and dark themes

CI starts from a clean dependency installation and runs browser security checks as well
See [SOURCE.md](SOURCE.md) for upstream attribution, runtime redistribution notices and licenses
