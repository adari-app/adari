import { posixCommand, shellQuote } from "./herdr/commands";
import type { ReadOnlyCommandRunner } from "../shared/changes/reader";

export const maxIndexBytes = 200 * 1024;
export const maxIndexFiles = 5_000;
const ttl = 30_000;

// NUL records keep names intact. Check each component, including tracked paths
// replaced by symlinks since staging. No file contents are opened.
const filter = String.raw`
  last if $. > 20000;
  last unless s/\0\z//;
  s{^\./}{};
  next if m{(?:^|/)(?:\.{0,2}|\.git)(?:/|$)}i;
  my $prefix = "";
  for my $part (split m{/}) {
    $prefix .= "/" if length $prefix;
    $prefix .= $part;
    next LINE if -l $prefix;
  }
  next unless -f _;
  print $_, "\0";
  last if ++$files >= ${maxIndexFiles};
`;

export function fileIndexCommand(cwd: string): string {
  const git = "git --no-optional-locks -c core.fsmonitor=false";
  const script = `cd -P ${shellQuote(cwd)} || exit 1
[ ! -L .git ] || exit 1
export GIT_NO_LAZY_FETCH=1
if [ "$(${git} rev-parse --is-inside-work-tree 2>/dev/null)" = true ]; then
  ${git} ls-files --cached --others --exclude-standard -z -- .
else
  find -P . \\( -type d \\( -name '.*' ! -name . -o -name node_modules -o -name target -o -name dist -o -name build \\) -prune \\) -o -print0
fi 2>/dev/null | head -c ${maxIndexBytes} | perl -0ne ${shellQuote(filter)}`;
  return posixCommand(script);
}

export function indexedPaths(output: string): string[] {
  const paths = new Set<string>();
  const bounded = Buffer.from(output).subarray(0, maxIndexBytes).toString();
  for (const path of bounded.split("\0").slice(0, -1)) {
    if (/[\p{Cc}\p{Cf}\\\uFFFD]|^[a-z]:/iu.test(path)) continue;
    if (path.split("/").some(part => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) continue;
    paths.add(path);
    if (paths.size === maxIndexFiles) break;
  }
  return [...paths];
}

export class FileIndex {
  private readonly entries = new Map<string, { runner: ReadOnlyCommandRunner; until: number; paths: Promise<string[]> }>();

  list(hostId: string, cwd: string, runner: ReadOnlyCommandRunner): Promise<string[]> {
    if (!cwd.startsWith("/") || cwd.length > 4096 || /\p{Cc}/u.test(cwd) || cwd.split("/").includes("..")) return Promise.resolve([]);
    const key = JSON.stringify([hostId, cwd]);
    const now = Date.now();
    const hit = this.entries.get(key);
    if (hit && hit.runner === runner && hit.until > now) return hit.paths;
    for (const [id, entry] of this.entries) if (entry.until <= now || id === key) this.entries.delete(id);
    if (this.entries.size >= 32) this.entries.delete(this.entries.keys().next().value!);
    const paths = runner.runReadOnlyCommand(fileIndexCommand(cwd), maxIndexBytes, AbortSignal.timeout(4000))
      .then(indexedPaths).catch(() => {
        if (this.entries.get(key)?.paths === paths) this.entries.delete(key);
        return [];
      });
    this.entries.set(key, { runner, until: now + ttl, paths });
    return paths;
  }
}
