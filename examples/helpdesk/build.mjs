import { cp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as esbuild } from 'esbuild';

/**
 * Builds Helpdesk into a folder: the static files a browser loads, what the two servers run, and
 * the vendor's view.
 *
 *   node build.mjs [--out dist]
 *
 *   public/                 index.html, host.css, main.js — the Helpdesk app
 *   server/lib.mjs          what server.mjs runs: the gateway, and the vendor's MCP server
 *   vendor/slot-picker.js   the vendor's MCP App view, which its server puts in a ui:// resource
 */

const here = fileURLToPath(new URL('.', import.meta.url));
const MARKER = '.helpdesk-build';

/** `tsconfig` lets a Braid checkout resolve the packages from source. */
export async function build({ out = join(here, 'dist'), tsconfig } = {}) {
  const target = resolve(out);
  const existing = await readdir(target).catch(() => []);
  if (existing.length > 0 && !existing.includes(MARKER))
    throw new Error(
      `refusing to clear ${target}: it is not empty and was not written by this build`,
    );
  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  await writeFile(join(target, MARKER), '');
  await cp(join(here, 'public'), join(target, 'public'), { recursive: true });

  const bundle = (entry, outfile, platform) =>
    esbuild({
      entryPoints: [join(here, entry)],
      outfile: join(target, outfile),
      bundle: true,
      format: 'esm',
      platform,
      target: platform === 'node' ? 'node20' : 'es2022',
      logLevel: 'silent',
      ...(tsconfig ? { tsconfig: resolve(tsconfig) } : {}),
    });
  await Promise.all([
    bundle('src/main.js', 'public/main.js', 'browser'),
    // the vendor's build, standing in for theirs: it is not served from the app's origin
    bundle('src/vendor/slot-picker.js', 'vendor/slot-picker.js', 'browser'),
    bundle('src/server-lib.js', 'server/lib.mjs', 'node'),
  ]);
  return target;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const flag = process.argv.indexOf('--out');
  const out = await build({
    ...(flag > 0 ? { out: process.argv[flag + 1] } : {}),
    ...(process.env.BRAID_TSCONFIG
      ? { tsconfig: process.env.BRAID_TSCONFIG }
      : {}),
  });
  console.log(`Helpdesk built into ${out}`);
}
