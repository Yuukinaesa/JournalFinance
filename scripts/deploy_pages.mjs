import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = process.cwd();
const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'jf-pages-'));

try {
    fs.cpSync(path.join(root, 'public'), staging, { recursive: true });
    fs.copyFileSync(path.join(root, 'pages', '_worker.js'), path.join(staging, '_worker.js'));

    const result = spawnSync(process.execPath, [
        'node_modules/wrangler/bin/wrangler.js',
        'pages',
        'deploy',
        staging,
        '--project-name',
        'journal-finance',
        '--branch',
        'main',
        '--commit-dirty=true'
    ], { stdio: 'inherit', cwd: root });

    process.exitCode = result.status ?? 1;
} finally {
    fs.rmSync(staging, { recursive: true, force: true });
}
