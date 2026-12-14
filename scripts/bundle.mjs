import { build } from "esbuild";
import { chmod, readFile, rm } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outdir = resolve(root, "packages/coding-agent/dist");
const pkg = JSON.parse(
  await readFile(resolve(root, "packages/coding-agent/package.json"), "utf8"),
);

const localPackages = {
  name: "local-packages",
  setup(build) {
    build.onResolve({ filter: /^@cletus\// }, (args) => {
      const name = args.path.split("/")[1];
      return { path: resolve(root, "packages", name, "src", "index.ts") };
    });
    build.onResolve({ filter: /^[^./]/ }, (args) => {
      if (args.kind === "entry-point" || isAbsolute(args.path)) return null;
      return { path: args.path, external: true };
    });
  },
};

// Wipe previous bundle artifacts so stale hashed chunks cannot linger in dist/.
await rm(outdir, { recursive: true, force: true });

// Bundle only the CLI entrypoint with ESM code-splitting so the dynamic
// import("@cletus/tui") stays in a lazy chunk and non-TUI invocations
// (--version, --help, -p, subcommands) never load @opentui/core.
await build({
  entryPoints: {
    cli: resolve(root, "packages/coding-agent/src/cli.ts"),
  },
  outdir,
  bundle: true,
  splitting: true,
  chunkNames: "chunks/[name]-[hash]",
  platform: "node",
  format: "esm",
  target: "node26",
  sourcemap: true,
  plugins: [localPackages],
  define: { __CLETUS_VERSION__: JSON.stringify(pkg.version) },
  logLevel: "warning",
});

await chmod(resolve(outdir, "cli.js"), 0o755);
