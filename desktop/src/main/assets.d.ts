// esbuild loaders (scripts/build.mjs): recorded terminal streams as bytes, text as strings.
declare module "*.hfx" {
  const bytes: Uint8Array;
  export default bytes;
}
declare module "*.txt" {
  const text: string;
  export default text;
}

// The desktop watcher bundle uses the relay's exact storage and wire validators.
declare module "*/relay/watcher/watcher.mjs" {
  export function isDirectEntry(metaUrl: string): boolean;
  export function readConfig(path: string): {
    backend: "herdr" | "tmux";
    savedHostId: string;
    relayUrl: string;
  };
}
declare module "*/relay/watcher/storage.mjs" {
  export function withPrivateDirectory<T>(path: string, fn: (dir: string, uid: number, verify: () => void) => T): T;
  export function systemSymlinkPathVariants(targetPath: string): string[];
}
declare module "*/relay/watcher/protocol.mjs" {
  export function uuid(value: unknown): value is string;
  export function hexDigest(value: unknown): value is string;
}
