const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve, sep } = require('node:path');
const { packAll } = require('./release-packages.cjs');
const { checkStdioConsumer } = require('./release-stdio-smoke.cjs');

process.chdir(resolve(__dirname, '..'));
const output = mkdtempSync(join(tmpdir(), 'mcp-knot-consumers-'));
const results = [];
const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const run = (args, cwd) =>
  execFileSync(args[0], args.slice(1), {
    cwd,
    encoding: 'utf8',
    timeout: 180000,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, CI: 'true' },
  });

async function main() {
  const artifacts = packAll(join(output, 'artifacts'));
  for (const [index, artifact] of artifacts.entries()) {
    const { pkg, directory } = artifact;
    const consumer = join(output, `consumer-${directory}`);
    mkdirSync(consumer);
    const candidates = artifacts.slice(0, index + 1);
    const dependencies = Object.fromEntries(
      candidates.map((item) => [item.pkg.name, `file:${item.tarball}`]),
    );
    // Candidate versions deliberately still match main. Overrides ensure that a
    // nested dependency cannot silently resolve to the old registry publication.
    writeFileSync(
      join(consumer, 'package.json'),
      JSON.stringify({
        name: `mcp-knot-consumer-${directory}`,
        private: true,
        type: 'module',
        packageManager: 'pnpm@10.6.4',
        dependencies,
        devDependencies: { typescript: '5.8.3', '@types/node': '22.20.5' },
        pnpm: { overrides: dependencies },
      }),
    );
    run(['pnpm', 'install', '--no-frozen-lockfile'], consumer);
    for (const candidate of candidates) {
      const installed = join(consumer, 'node_modules', candidate.pkg.name);
      assert.ok(
        realpathSync(installed).startsWith(`${realpathSync(consumer)}${sep}`),
        'Consumer must not link to workspace packages',
      );
      assert.equal(
        hash(join(installed, candidate.pkg.main)),
        hash(join(candidate.extracted, candidate.pkg.main)),
      );
    }
    const entrypoints = Object.keys(pkg.exports).map(
      (key) => pkg.name + (key === '.' ? '' : key.slice(1)),
    );
    const imports = entrypoints
      .map((name, i) => `import * as entry${i} from ${JSON.stringify(name)}; void entry${i};`)
      .join('\n');
    writeFileSync(join(consumer, 'consumer.mts'), `${imports}\n`);
    writeFileSync(
      join(consumer, 'consumer.mjs'),
      `${imports}\nconsole.log('Runtime entrypoints passed');\n`,
    );
    run([process.execPath, 'consumer.mjs'], consumer);
    run(
      [
        'pnpm',
        'exec',
        'tsc',
        '--noEmit',
        '--strict',
        '--skipLibCheck',
        'false',
        '--module',
        'NodeNext',
        '--moduleResolution',
        'NodeNext',
        '--target',
        'ES2022',
        '--types',
        'node',
        'consumer.mts',
      ],
      consumer,
    );
    const result = {
      package: pkg.name,
      version: pkg.version,
      entrypoints,
      runtime: 'pass',
      strictTypes: 'pass',
    };
    if (directory === 'cli') {
      const bin = join(consumer, 'node_modules', pkg.name, pkg.bin['mcp-knot']);
      assert.ok(
        run([process.execPath, bin, '--version'], consumer)
          .split('\n')
          .includes(`MCP Knot CLI v${pkg.version}`),
      );
      assert.match(run([process.execPath, bin, '--help'], consumer), /--config/);
      result.stdio = [
        await checkStdioConsumer(consumer, output),
        await checkStdioConsumer(consumer, output, true),
      ];
    }
    results.push(result);
    console.log(JSON.stringify(result));
  }
}
main()
  .then(() => {
    rmSync(output, { recursive: true, force: true });
    console.log(
      'Four clean consumers, all public entrypoints, strict types and real CLI stdio passed.',
    );
  })
  .catch((error) => {
    console.error(error.message);
    if (error.stdout) console.error(error.stdout.toString());
    if (error.stderr) console.error(error.stderr.toString());
    console.error(`Consumer evidence retained at ${output}`);
    process.exitCode = 1;
  });
