import { chmod, copyFile, lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';

const ROOT = await realpath(fileURLToPath(new URL('..', import.meta.url)));
const DIST = join(ROOT, 'dist');
const target = String(process.argv[2] || '').toLowerCase();
if (!['agent','server'].includes(target)) {
  console.error('Usage: node scripts/build-release.js <agent|server>');
  process.exit(1);
}
if (target === 'server' && process.platform !== 'linux') {
  console.error('Build the server release on Linux for the target architecture.');
  process.exit(1);
}

const sourcePackage = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
const out = join(DIST, target);
const windowsAgent = target === 'agent' && process.platform === 'win32';
if (windowsAgent) {
  // Match the output directory, not process names such as node.exe. Stopping
  // the tray closes its stdin pipe so the Agent can exit on its own first.
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    $root = $env:MOCHIMONO_RELEASE_DIR + '\\'
    $tray = $root + 'Mochimono.exe'
    function ReleaseProcesses {
      Get-Process | Where-Object {
        $_.Path -and $_.Path.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)
      }
    }
    $processes = @(ReleaseProcesses)
    if ($processes.Count) {
      Write-Host 'Stopping the running Mochimono release...'
      $processes | Where-Object { $_.Path -eq $tray } | ForEach-Object {
        Stop-Process -InputObject $_ -Force
      }
      $deadline = [DateTime]::UtcNow.AddSeconds(3)
      do {
        $remaining = @(ReleaseProcesses)
        if (!$remaining.Count) { break }
        Start-Sleep -Milliseconds 100
      } while ([DateTime]::UtcNow -lt $deadline)
      foreach ($process in $remaining) {
        if (!$process.HasExited) {
          try { Stop-Process -InputObject $process -Force }
          catch { if (!$process.HasExited) { throw } }
          if (!$process.WaitForExit(3000)) { throw "Could not stop Mochimono process $($process.Id)" }
        }
      }
    }
  `], { env:{ ...process.env, MOCHIMONO_RELEASE_DIR:out }, stdio:'inherit', windowsHide:true });
}
await rm(out, { recursive:true, force:true });
await mkdir(out, { recursive:true });

const agentFiles = new Set(['lib/sqlite-format.js', 'web/cache-records.js', 'agent-entry.js', 'agent.js', 'client-gateway.js', 'client-import.js', 'lib/folder-journal.js', 'lib/ntfs-journal.cs']);
const serverFiles = new Set([
  'server-entry.js', 'server.js', 'server-auth.js', 'backup-policy-server.js', 'browse-server.js', 'collections-server.js',
  'compression-server.js', 'device-identity-server.js', 'folder-tree-server.js', 'friend-signaling-server.js',
  'integrity-server.js', 'metadata-server.js', 'protection-server.js', 'rendition-remote-server.js',
  'source-scope-server.js', 'tags-server.js', 'thumbnail-server.js',
  'production-entry.js', 'production-accounts.js', 'production-libraries.js',
  'lib/account-password.js', 'lib/backup-health.js', 'lib/db.js', 'lib/sqlite-format.js', 'lib/durable-file.js', 'lib/hosted-changes.js', 'lib/hosted-timeline.js', 'lib/server-context.js',
  'lib/server-http.js', 'lib/server-quota.js', 'lib/server-stats.js', 'lib/server-thumbnail-worker.js', 'lib/server-web.js',
  'lib/hosted-cache.js', 'lib/pack-library.js', 'lib/server-io.js', 'lib/server-io-worker.js', 'lib/server-ledger.js',
  'lib/storage-identity.js', 'lib/store.js', 'lib/storage-tier.js',
  'lib/pack-store.js', 'lib/pack-overlay.js', 'lib/pack-catalog.js', 'lib/pack-http.js', 'lib/pack-wire.js',
  'lib/pack-maintenance.js', 'lib/pack-filter.js',
  'web/admin.html', 'web/admin.css', 'web/admin.js', 'web/hosted-outline.js', 'web/cache-records.js', 'web/local-date.js', 'web/search-query.js',
  'deploy/mochimono.env.example', 'deploy/mochimono.service', 'deploy/nginx.conf'
]);
const withS3 = target === 'server' && process.env.MOCHIMONO_BUILD_S3 === '1';
if (withS3) for (const name of ['client.js','package.json','package-lock.json']) serverFiles.add(`lib/s3/${name}`);
const webAsset = /^(?:agent-web|web)\/[^/]+\.(?:js|css|html|ico)$/;
const tracked = execFileSync('git', ['ls-files', '--cached', '-z'], { cwd:ROOT, encoding:'utf8' });
const inputs = new Set(tracked.split('\0'));
for (const file of target === 'server' ? serverFiles : agentFiles) inputs.add(file);
for (const file of inputs) {
  const required = (target === 'agent' ? agentFiles : serverFiles).has(file);
  const asset = webAsset.test(file) && (target === 'agent' || file.startsWith('web/'));
  if (!required && !asset && !(target === 'agent' && /^lib\/[^/]+\.js$/.test(file))) continue;
  const source = join(ROOT, file);
  const entry = await lstat(source).catch(error => {
    // The Git index still lists files deleted in the working tree.
    if (error.code === 'ENOENT' && !required) return null;
    throw error;
  });
  if (!entry) continue;
  if (!entry.isFile() || await realpath(source) !== source) {
    throw new Error(`Release input is not a regular file: ${file}`);
  }
  const destination = join(out, file);
  await mkdir(dirname(destination), { recursive:true });
  await copyFile(source, destination);
}

const agentDependencies = sourcePackage.dependencies;
const releasePackage = {
  name:`mochimono-${target}`,
  version:sourcePackage.version,
  private:true,
  type:'module',
  engines:sourcePackage.engines,
  scripts:target === 'agent'
    ? { start:'node agent-entry.js' }
    : { start:'node production-entry.js' },
  dependencies:target === 'agent' ? agentDependencies : {}
};

async function run(command, args, cwd) {
  const windows = process.platform === 'win32';
  const exe = windows && command === 'npm' ? (process.env.ComSpec || 'cmd.exe') : command;
  const finalArgs = windows && command === 'npm'
    ? ['/d','/s','/c',`npm.cmd ${args.join(' ')}`]
    : args;
  const code = await new Promise((resolvePromise, reject) => {
    const child = spawn(exe, finalArgs, { cwd, stdio:'inherit', windowsHide:true });
    child.once('error', reject);
    child.once('close', resolvePromise);
  });
  if (code) throw new Error(`${command} exited with ${code}`);
}

if (target === 'agent') {
  console.log('Installing Agent runtime dependencies...');
  await copyFile(join(ROOT, 'package.json'), join(out, 'package.json'));
  await copyFile(join(ROOT, 'package-lock.json'), join(out, 'package-lock.json'));
  await run('npm', ['ci','--omit=dev','--no-audit','--no-fund'], out);
  await rm(join(out, 'package-lock.json'));
} else {
  if (withS3) execFileSync('npm',['ci','--omit=dev','--ignore-scripts','--no-audit','--no-fund'],{cwd:join(out,'lib/s3'),stdio:'inherit'});
  else console.log('Server uses Node built-ins only; no npm runtime dependencies to install.');
}
await writeFile(join(out, 'package.json'), `${JSON.stringify(releasePackage, null, 2)}\n`);

const runtime = join(out, 'runtime');
await mkdir(runtime, { recursive:true });
const executable = process.platform === 'win32' ? 'node.exe' : 'node';
const runtimeNode = join(runtime, executable);
await copyFile(process.execPath, runtimeNode);
if (process.platform !== 'win32') await chmod(runtimeNode, 0o755);

if (target === 'agent') {
  if (process.platform === 'win32') {
    const csc = join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe');
    await run(csc, [
      '/nologo', '/target:winexe', '/optimize+', '/out:Mochimono.exe',
      '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll',
      '/win32icon:agent-web/favicon.ico', join(ROOT, 'scripts', 'windows-tray.cs')
    ], out);
  } else {
    await writeFile(join(out, 'mochimono'), `#!/bin/sh\nset -eu\nHERE="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"\nexec "$HERE/runtime/node" "$HERE/agent-entry.js"\n`, { mode:0o755 });
  }
}

await writeFile(join(out, 'RELEASE.txt'), [
  `Mochimono ${target} ${sourcePackage.version}`,
  `Built with ${process.version} for ${process.platform}-${process.arch}.`,
  target === 'agent'
    ? `Start with ${process.platform === 'win32' ? 'Mochimono.exe' : './mochimono'}. Keep all files together. User data is stored in the normal Mochimono config location.`
    : `This directory includes its Node runtime${withS3 ? ' and S3 client' : ''}. Configure deploy/mochimono.env.example and run behind an HTTPS reverse proxy.`
].join('\n') + '\n');

console.log(`Release ready: ${out}`);
if (windowsAgent) {
  console.log('Opening Mochimono...');
  const tray = spawn(join(out, 'Mochimono.exe'), { cwd:out, detached:true, stdio:'ignore' });
  await new Promise((resolve, reject) => {
    tray.once('spawn', resolve);
    tray.once('error', reject);
  });
  tray.unref();
}
