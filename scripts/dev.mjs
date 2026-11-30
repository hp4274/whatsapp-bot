import { spawn } from 'node:child_process';

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const children = [
    // Node refuses to spawn npm.cmd without a shell on Windows; a single command string keeps it warning-free.
    spawn(`${npm} --prefix server run dev`, { stdio: 'inherit', shell: true }),
    spawn(`${npm} --prefix web start`, { stdio: 'inherit', shell: true }),
];

let shuttingDown = false;

function stopAll(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const child of children) {
        if (!child.killed) child.kill(signal);
    }
}

for (const child of children) {
    child.on('exit', (code, signal) => {
        if (!shuttingDown) {
            stopAll(signal ?? 'SIGTERM');
            process.exitCode = code ?? 1;
        }
    });
}

process.on('SIGINT', () => stopAll('SIGINT'));
process.on('SIGTERM', () => stopAll('SIGTERM'));
