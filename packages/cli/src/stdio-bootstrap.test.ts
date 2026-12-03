import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

describe('CLI executable output routing before dependency initialization', () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'mcp-cli-bootstrap-'));
    await mkdir(join(directory, 'bin'));
    await mkdir(join(directory, 'dist'));
    await writeFile(join(directory, 'package.json'), '{"type":"module"}');
    await writeFile(
      join(directory, 'bin/mcp-knot.js'),
      await readFile(new URL('../bin/mcp-knot.js', import.meta.url)),
    );
    await writeFile(
      join(directory, 'dist/cli.js'),
      `
      console.info('dependency initialization');
      if (process.argv.includes('--help') || process.argv.includes('--version')) {
        console.log('MCP Knot CLI v0.2.0');
      } else {
        console.log('startup diagnostic');
        console.debug('debug diagnostic');
        process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:1,result:{}})+'\\n');
      }
    `,
    );
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('leaves stdout exclusively for protocol frames even during imports', () => {
    const output = execFileSync(process.execPath, [join(directory, 'bin/mcp-knot.js')], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(
      output
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    ).toEqual([{ jsonrpc: '2.0', id: 1, result: {} }]);
  });

  it.each(['--help', '--version'])('keeps %s user output on stdout', (flag) => {
    const output = execFileSync(process.execPath, [join(directory, 'bin/mcp-knot.js'), flag], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(output.trim()).toBe('MCP Knot CLI v0.2.0');
  });
});
