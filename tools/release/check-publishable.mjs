#!/usr/bin/env node
/**
 * Refuses to let an unpublishable or unloadable package reach `nx release publish`.
 *
 * Why this exists: `ngc` in *full* compilation mode injects a `prepublishOnly` script into the
 * emitted package.json that fails `npm publish` on purpose — full-mode output is locked to one
 * exact Angular version and must never ship. CI's `npm pack --dry-run` does not run
 * `prepublishOnly` (only `publish` does), so a library built in full mode passes every CI check
 * and then fails the release. Two of seventeen packages did exactly that on the first dry run.
 *
 * Five checks, because they catch different things:
 *
 *   1. Source — every project built with `@nx/angular:package` must set
 *      `angularCompilerOptions.compilationMode: "partial"` in its production tsconfig. This names
 *      the cause, so the failure message says which file to fix.
 *   2. Output — no `@braidlabs/*` package.json under `dist/` may carry a `prepublishOnly` script.
 *      This names the symptom, so any *future* mechanism that produces unpublishable output is
 *      caught even if it is not the one above.
 *   3. Output — every package a shipped module statically imports must be declared in that
 *      package's dependencies or peerDependencies. In-repo tests cannot see this: the workspace's
 *      node_modules has everything, so only a consumer's clean install fails.
 *   4. Output — `@braidlabs/core` and `@braidlabs/gateway` neither depend on nor refer to
 *      OpenTelemetry, which is opt-in through `@braidlabs/otel`.
 *   5. Output — every package ships the repository's LICENSE, and `@braidlabs/core` keeps the
 *      web-fragments MIT notice, in its LICENSE and in the headers of the modules derived from it.
 *
 * Run after `build`, before `publish`. Exits 1 with every violation listed, not just the first.
 */
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { builtinModules } from 'node:module';

const root = resolve(new URL('../../', import.meta.url).pathname);
const failures = [];

// --- 1. source: partial compilation on every Angular package project -------------------------

function* projectFiles(dir) {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist' || entry.startsWith('.')) continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) yield* projectFiles(path);
    else if (entry === 'project.json') yield path;
  }
}

function readJson(path) {
  // tsconfig files may carry comments; strip line comments only — block comments are rare here.
  const text = readFileSync(path, 'utf8').replace(/^\s*\/\/.*$/gm, '');
  return JSON.parse(text);
}

for (const projectPath of projectFiles(join(root, 'libs'))) {
  const project = readJson(projectPath);
  const build = project.targets?.build;
  if (build?.executor !== '@nx/angular:package') continue;

  const configName = build.defaultConfiguration ?? 'production';
  const tsConfigRel = build.configurations?.[configName]?.tsConfig ?? build.options?.tsConfig;
  if (!tsConfigRel) {
    failures.push(`${project.name}: no tsConfig on the "${configName}" build configuration`);
    continue;
  }

  const tsConfigPath = join(root, tsConfigRel);
  if (!existsSync(tsConfigPath)) {
    failures.push(`${project.name}: ${tsConfigRel} does not exist`);
    continue;
  }

  const mode = readJson(tsConfigPath).angularCompilerOptions?.compilationMode;
  if (mode !== 'partial') {
    failures.push(
      `${project.name}: ${tsConfigRel} has compilationMode ${JSON.stringify(mode ?? 'unset')} — ` +
        `set angularCompilerOptions.compilationMode to "partial" or npm publish will refuse it`,
    );
  }
}

// --- 2. output: no publish-blocking script in anything we ship ------------------------------

function* distPackages(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (!statSync(path).isDirectory()) continue;
    const pkg = join(path, 'package.json');
    if (existsSync(pkg)) yield pkg;
    else yield* distPackages(path); // libs/angular/* nests one level deeper
  }
}

// --- 3. output: every package a shipped module imports is one the manifest declares --------
//
// 0.2.0 shipped @braidlabs/skew and @braidlabs/contract importing `tslib` (an es2015 target with
// importHelpers) and @braidlabs/sw importing @braidlabs/gateway and @braidlabs/data, none of them
// declared — every one threw on import in a clean install, while passing every in-repo test,
// because the workspace's node_modules has everything. Static imports only: a dynamic
// `import('x')` is how a package reaches an optional dependency on purpose.

const STATIC_IMPORT = /^\s*(?:import|export)\b[^;'"]*?\bfrom\s*['"]([^'"]+)['"]|^\s*import\s*['"]([^'"]+)['"]/gm;
const builtins = new Set(builtinModules);

function* moduleFiles(dir) {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules') continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) yield* moduleFiles(path);
    else if (/\.m?js$/.test(entry)) yield path;
  }
}

function packageOf(specifier) {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

function undeclaredImports(pkgDir, pkg) {
  const declared = new Set(
    Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies }),
  );
  const missing = new Set();
  for (const file of moduleFiles(pkgDir)) {
    for (const match of readFileSync(file, 'utf8').matchAll(STATIC_IMPORT)) {
      const specifier = match[1] ?? match[2];
      if (specifier.startsWith('.') || specifier.startsWith('node:')) continue;
      const name = packageOf(specifier);
      if (builtins.has(name) || name === pkg.name || declared.has(name)) continue;
      missing.add(name);
    }
  }
  return [...missing];
}

// --- 4. output: OpenTelemetry only through @braidlabs/otel ---------------------------------
//
// Tracing is opt-in. A deployment that never installs @braidlabs/otel must not pull OpenTelemetry
// in through the runtime or the gateway — not as a dependency, not in an import, not in a type.

const OTEL_FREE = new Set(['@braidlabs/core', '@braidlabs/gateway']);

function* outputFiles(dir) {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules') continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) yield* outputFiles(path);
    else if (/\.(m?js|d\.ts)$/.test(entry)) yield path;
  }
}

function reachesOpenTelemetry(pkgDir, pkg) {
  const declared = Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies });
  if (declared.some((name) => name.startsWith('@opentelemetry/'))) return true;
  for (const file of outputFiles(pkgDir)) {
    if (readFileSync(file, 'utf8').includes('@opentelemetry/')) return true;
  }
  return false;
}

// --- 5. output: the licence travels with every package -------------------------------------
//
// MIT requires the copyright and permission notice in every copy, and @braidlabs/core carries
// code derived from web-fragments, whose MIT notice ("Copyright (c) Web Fragment Authors") the
// root LICENSE reproduces. So every package's root must hold that LICENSE, byte for byte (a
// symlink that checked out as a text file, or a stale copy, is caught), and core must still carry
// the web-fragments notice: in its LICENSE and in the `/*! @license MIT` header of each derived
// module. tsc keeps `/*!` comments; this fails if a build setting or an edit ever drops them.
//
// The derived modules are the fixed list below, so deleting a header in source is caught, plus
// any other core source file that carries the notice, so a newly derived module is covered
// without anyone remembering to add it here.

const LICENSE_TEXT = readFileSync(join(root, 'LICENSE'));
const UPSTREAM_NOTICE = 'Web Fragment Authors';
const CORE_SRC = join(root, 'libs', 'core', 'src');
const KNOWN_DERIVED_MODULES = [
  'adapters/compat-adapter',
  'compat/born-inert-scripts',
  'compat/document-facade',
  'compat/document-member-classification',
  'compat/document-overrides',
  'compat/document-surface.generated',
  'compat/fragment-boundary',
  'compat/metadata',
  'compat/navigation-bus',
  'compat/realm-patches',
  'compat/script-execution',
  'realm/realm-manager',
  'utils/assert',
  'utils/selector-helpers',
];

function* coreSourceModules(dir) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) yield* coreSourceModules(path);
    else if (entry.endsWith('.ts') && !/\.(spec|test|d)\.ts$/.test(entry)) yield path;
  }
}

const CORE_DERIVED_MODULES = new Set(KNOWN_DERIVED_MODULES);
for (const file of coreSourceModules(CORE_SRC)) {
  if (readFileSync(file, 'utf8').includes(UPSTREAM_NOTICE)) {
    CORE_DERIVED_MODULES.add(file.slice(CORE_SRC.length + 1, -'.ts'.length));
  }
}

function licenceFailures(pkgDir, pkg) {
  const where = pkgDir.replace(root + '/', '');
  const licencePath = join(pkgDir, 'LICENSE');
  if (!existsSync(licencePath)) {
    return [
      `${pkg.name}: ${where} has no LICENSE — copy the root LICENSE in through the build ` +
        '(a tsc build asset, or a LICENSE symlink in an ng-packagr project)',
    ];
  }
  const found = [];
  const licence = readFileSync(licencePath);
  if (licence.toString('utf8').startsWith('../')) {
    found.push(
      `${pkg.name}: ${where}/LICENSE holds a symlink's target path, not the licence — the project's ` +
        'LICENSE symlink checked out as a text file (on Windows, enable git core.symlinks)',
    );
  } else if (!licence.equals(LICENSE_TEXT)) {
    found.push(`${pkg.name}: ${where}/LICENSE differs from the repository's LICENSE`);
  }
  if (pkg.name === '@braidlabs/core') {
    // Equality above already implies this unless the root LICENSE itself lost the notice.
    if (!licence.includes(UPSTREAM_NOTICE)) {
      found.push(`${pkg.name}: ${where}/LICENSE lacks the web-fragments notice ("${UPSTREAM_NOTICE}")`);
    }
    for (const module of CORE_DERIVED_MODULES) {
      const file = join(pkgDir, 'src', `${module}.js`);
      if (!existsSync(file)) {
        found.push(
          `${pkg.name}: ${where}/src/${module}.js is missing — rebuild, or update KNOWN_DERIVED_MODULES if it moved`,
        );
      } else if (!readFileSync(file, 'utf8').includes(UPSTREAM_NOTICE)) {
        found.push(`${pkg.name}: ${where}/src/${module}.js lost its web-fragments licence header`);
      }
    }
  }
  return found;
}

let shipped = 0;
for (const pkgPath of distPackages(join(root, 'dist', 'libs'))) {
  const pkg = readJson(pkgPath);
  if (!pkg.name?.startsWith('@braidlabs/')) continue;
  shipped += 1;
  if (pkg.scripts?.prepublishOnly) {
    failures.push(
      `${pkg.name}: ${dirname(pkgPath).replace(root + '/', '')}/package.json carries a prepublishOnly ` +
        `script — this output was compiled in full mode and cannot be published`,
    );
  }
  const missing = undeclaredImports(dirname(pkgPath), pkg);
  if (missing.length > 0) {
    failures.push(
      `${pkg.name}: imports ${missing.join(', ')} without declaring ${missing.length === 1 ? 'it' : 'them'} ` +
        `in dependencies or peerDependencies — a clean install would fail to load it`,
    );
  }
  if (OTEL_FREE.has(pkg.name) && reachesOpenTelemetry(dirname(pkgPath), pkg)) {
    failures.push(`${pkg.name}: depends on or refers to OpenTelemetry — that belongs in @braidlabs/otel alone`);
  }
  failures.push(...licenceFailures(dirname(pkgPath), pkg));
}

if (shipped === 0) {
  failures.push('no @braidlabs/* packages found under dist/libs — run the build before this check');
}

// --- report -------------------------------------------------------------------------------

if (failures.length > 0) {
  console.error('\nrelease check: unpublishable output\n');
  for (const failure of failures) console.error(`  ✗ ${failure}`);
  console.error('');
  process.exit(1);
}

console.log(
  `release check: ${shipped} @braidlabs packages publishable, every Angular library in partial mode, ` +
    'every imported package declared, OpenTelemetry only in @braidlabs/otel, ' +
    'LICENSE in every package and the web-fragments notice in @braidlabs/core',
);
