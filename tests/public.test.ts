import { expect, test } from "bun:test";
import { join } from "node:path";
import { withPackage, run, root } from "./install.test";

const allowed = /^(?:package\/(?:src\/[^/]+\.ts|web\/[^/]+\.(?:js|css|html)|\.omp-plugin\/plugin\.json|package\.json|README\.md|SOURCE\.md|LICENSE))$/;
const domains: Record<string, true> = { "github.com": true, "registry.npmjs.org": true, "www.w3.org": true, "www.apache.org": true, "opensource.org": true, "mozilla.org": true, "127.0.0.1": true, "localhost": true, "blocked.invalid": true, "example.invalid": true, "evil.invalid": true };
const publicPath = /^(?:src\/[^/]+\.ts|web\/[^/]+\.(?:js|css|html)|tests\/(?:[^/]+\.ts|fixtures\/[^/]+\.(?:html|mmd))|\.github\/workflows\/ci\.yml|\.omp-plugin\/plugin\.json|package\.json|bun\.lock|README\.md|SOURCE\.md|LICENSE|\.gitignore)$/;

test("the public archive ships only runtime files, public references and pinned public dependencies", async () => {
  await withPackage(async ({ paths, packageDir }) => {
    const privateArtifacts: string[] = [];
    function audit(path: string, text: string) {
      if (/(?:\/Users\/|\/home\/|file:\/\/|BEGIN [A-Z ]*PRIVATE KEY|\b(?:ghp|github_pat)_[A-Za-z0-9_]+)/.test(text)) privateArtifacts.push(path);
      for (const match of text.matchAll(/https?:\/\/([^\s/"'<>`;)]+)/g)) {
        const host = match[1]!.split(":")[0]!;
        if (!domains[host]) privateArtifacts.push(`${path}: ${host}`);
      }
    }
    for (const path of paths) {
      if (!allowed.test(path)) privateArtifacts.push(path);
      audit(path, await Bun.file(join(packageDir, path.slice("package/".length))).text());
    }
    const repositoryPaths = (await run([Bun.which("git")!, "ls-files", "--cached", "--others", "--exclude-standard", "-z"], root)).split("\0").filter(Boolean);
    for (const path of repositoryPaths) {
      if (!publicPath.test(path)) privateArtifacts.push(path);
      if (path.startsWith("tests/") || path.startsWith(".github/") || path === "bun.lock" || path === ".gitignore") audit(path, await Bun.file(join(root, path)).text());
    }
    expect(privateArtifacts).toEqual([]);
    const pkg = await Bun.file(join(packageDir, "package.json")).json();
    for (const version of Object.values(pkg.dependencies)) expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    for (const name of Object.keys(pkg.scripts ?? {})) expect(["preinstall", "install", "postinstall", "prepare"]).not.toContain(name);
    expect(paths).toContain("package/LICENSE");
    expect(paths).toContain("package/SOURCE.md");
    expect(paths).toContain("package/README.md");
    const lock = await Bun.file(join(root, "bun.lock")).text();
    expect(lock).not.toMatch(/https?:\/\/(?!registry\.npmjs\.org\/)/);
    const metadata = await run([Bun.which("git")!, "log", "--format=%aN <%aE>%n%cN <%cE>"], root);
    for (const identity of metadata.trim().split("\n")) {
      // Временный merge-коммит pull request подписывает сам GitHub
      expect(identity).toMatch(/^(?:GitHub <noreply@github\.com>|[^<>]+ <[A-Za-z0-9+_-]+@users\.noreply\.github\.com>)$/);
    }
  });
});
