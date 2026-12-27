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

Registered tools are `visual_show`, `visual_events` and `visual_close`
The first HTML preview requires a trusted user confirmation in OMP, even without another plugin
Declining keeps the conversation in chat and does not repeatedly prompt
Auto diagram mode is not permission to show HTML
Selections are feedback, never approval to implement or execute commands

Example `visual_show` arguments:

```json
{
  "title": "Layout options",
  "html": "<div class='options'><button data-choice='compact'>Compact</button><button data-choice='spacious'>Spacious</button></div>"
}
```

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
Legacy `toggleSelect` and `brainstorm.choice` templates are adapted to this restricted interface, not evaluated in the parent page
Unsupported operations produce local diagnostics with no fallback to privileged execution
External URLs and navigation are blocked
Use named base64 `assets` and `asset:name` markup for local resources, never file paths

Limits include 1 MiB HTML, 8 MiB decoded assets, 32 MiB VM heap, 256 KiB VM stack and 500 ms per execution turn
A screen owns a terminable Worker and VM, replacements and branch changes invalidate old events and delayed updates
History displays saved state rather than re-running old scripts
`visual_events` requires the issued current `screenId`; null means no feedback, an empty selection means the user cleared it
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
CI starts from a clean dependency installation and runs browser security checks as well
See [SOURCE.md](SOURCE.md) for upstream attribution, runtime redistribution notices and licenses
