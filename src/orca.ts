export type Environment = Record<string, string | undefined>;
export type Run = (file: string, args: string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

export function cliCommand(env: Environment, platform = process.platform): string {
  if (env.ORCA_CLI_COMMAND) return env.ORCA_CLI_COMMAND;
  if (env.ORCA_DEV_REPO_ROOT) return "orca-dev";
  if (platform === "linux") return "orca-ide";
  return "orca";
}

export function createRunner(env: Environment): Run {
  const childEnv: Environment = {};
  for (const key of ["PATH", "HOME", "TMPDIR", "XDG_RUNTIME_DIR", "ORCA_DEV_REPO_ROOT", "ORCA_TERMINAL_HANDLE", "ORCA_TAB_ID"]) {
    if (env[key] !== undefined) childEnv[key] = env[key];
  }
  return async (file, args) => {
    const child = Bun.spawn([file, ...args], {
      env: childEnv, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      timeout: 5000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024,
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
  };
}
