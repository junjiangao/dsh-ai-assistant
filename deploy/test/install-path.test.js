import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

const REPO_ROOT = join(import.meta.dirname, '..', '..');
const NODE_BIN = process.execPath;
const NODE_BIN_DIR = dirname(realpathSync(NODE_BIN));

/**
 * 构建最小可执行沙箱，运行真实 deploy/install.sh --local 并读取渲染出的 systemd 单元。
 * @param {{ userPath: string[], withFnmDefault?: boolean }} options
 */
function runInstallInSandbox(options) {
  const root = mkdtempSync(join(tmpdir(), 'install-path-'));
  try {
    const repo = join(root, 'repo');
    const fakeHome = join(root, 'fake-home');
    const assistantHome = join(root, 'assistant-home');
    const configDir = join(root, 'config');
    const xdgConfig = join(root, 'xdg-config');
    const binDir = join(root, 'shims');

    mkdirSync(join(repo, 'deploy', 'systemd'), { recursive: true });
    mkdirSync(join(repo, 'deploy', 'bin'), { recursive: true });
    mkdirSync(join(repo, 'node_modules', 'js-yaml'), { recursive: true });
    mkdirSync(join(repo, 'packages', 'assistant-bundle'), { recursive: true });
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    copyFileSync(join(REPO_ROOT, 'deploy', 'install.sh'), join(repo, 'deploy', 'install.sh'));
    chmodSync(join(repo, 'deploy', 'install.sh'), 0o755);
    for(const file of ['local-packages.mjs','profile-bundles.mjs'])copyFileSync(join(REPO_ROOT,'deploy',file),join(repo,'deploy',file));
    writeFileSync(join(repo,'deploy/profile-preflight.mjs'),'// preflight is independently tested\n');
    mkdirSync(join(repo,'packages/assistant-runtime/src'),{recursive:true});
    copyFileSync(join(REPO_ROOT,'packages/assistant-runtime/src/state-files.js'),join(repo,'packages/assistant-runtime/src/state-files.js'));
    copyFileSync(
      join(REPO_ROOT, 'deploy', 'systemd', 'dsh-assistant.service.in'),
      join(repo, 'deploy', 'systemd', 'dsh-assistant.service.in')
    );
    cpSync(join(REPO_ROOT, 'deploy', 'templates'), join(repo, 'deploy', 'templates'), { recursive: true });

    writeFileSync(join(repo, 'deploy', 'gen-preset.mjs'), [
      "const BASELINE_VERSION = '9.9.9-test';",
      "if (process.argv.includes('--print-web-app')) {",
      "  process.stdout.write('/fake/dsh-web-app\\n');",
      '}',
      ''
    ].join('\n'));
    writeFileSync(join(repo, 'deploy', 'bin', 'identity-snapshot.sh'), '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(join(repo, 'deploy', 'bin', 'identity-snapshot.sh'), 0o755);
    writeFileSync(join(repo, 'packages', 'assistant-bundle', 'package.json'), '{"name":"@junjiangao/assistant-bundle"}\n');

    const dshBin = join(binDir, 'dsh');
    writeFileSync(dshBin, [
      '#!/usr/bin/env bash',
      'if [ "${1:-}" = "--version" ]; then echo "9.9.9-test"; exit 0; fi',
      'if [ "${1:-}" = "plugin" ] && [ "${4:-}" = "add" ]; then',
      '  mkdir -p "$DSH_HOME/profiles/assistant/node_modules/@junjiangao/assistant-bundle"',
      '  printf \'{"dependencies":{"@junjiangao/assistant-bundle":"file:%s"}}\\n\' "$REPO_BUNDLE" > "$DSH_HOME/profiles/assistant/package.json"',
      '  printf \'{"name":"@junjiangao/assistant-bundle"}\\n\' > "$DSH_HOME/profiles/assistant/node_modules/@junjiangao/assistant-bundle/package.json"',
      '  exit 0',
      'fi',
      'exit 0',
      ''
    ].join('\n'));
    chmodSync(dshBin, 0o755);

    const pnpmBin = join(binDir, 'pnpm');
    writeFileSync(pnpmBin, '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(pnpmBin, 0o755);

    const systemctlBin = join(binDir, 'systemctl');
    writeFileSync(systemctlBin, '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(systemctlBin, 0o755);

    let expectedNodeDir = NODE_BIN_DIR;
    if (options.withFnmDefault) {
      const fnmDefault = join(fakeHome, '.local', 'share', 'fnm', 'aliases', 'default', 'bin');
      mkdirSync(fnmDefault, { recursive: true });
      symlinkSync(NODE_BIN, join(fnmDefault, 'node'));
      expectedNodeDir = fnmDefault;
    }

    const pathValue = [binDir, NODE_BIN_DIR, ...options.userPath, '/usr/bin', '/bin'].join(':');
    execFileSync('bash', [join(repo, 'deploy', 'install.sh'), '--local', '--home', assistantHome], {
      env: {
        HOME: fakeHome,
        XDG_CONFIG_HOME: xdgConfig,
        ASSISTANT_CONFIG_DIR: configDir,
        DSH_BIN: dshBin,
        REPO_BUNDLE: join(repo, 'packages', 'assistant-bundle'),
        PATH: pathValue,
      },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const unitPath = join(xdgConfig, 'systemd', 'user', 'dsh-assistant.service');
    const unitText = readFileSync(unitPath, 'utf8');
    const envLine = unitText.split('\n').find((line) => line.startsWith('Environment=PATH=') || line.startsWith('Environment="PATH='));
    return {
      unitText,
      envLine: envLine ?? '',
      fakeHome,
      expectedNodeDir,
      expectedPnpmDir: realpathSync(binDir),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('deploy/install.sh：systemd 服务 PATH 继承与净化', () => {
  it('置顶 node、pnpm、~/.local/bin，继承用户 PATH，过滤临时与相对目录且不硬编码 ~/.cargo/bin', () => {
    const res = runInstallInSandbox({
      withFnmDefault: true,
      userPath: [
        '/run/user/14397/fnm_multishells/1929675_1796125568885/bin',
        '/var/cache/fnm_multishells/999/bin',
        '/tmp/ephemeral/bin',
        './relative/bin',
        '',
        '/opt/go/bin/',
        '/opt/custom/bin',
        '/opt/go/bin',
      ],
    });

    assert.ok(res.envLine.startsWith('Environment=PATH='), '普通路径不应加多余引号：' + res.envLine);
    const segments = res.envLine.slice('Environment=PATH='.length).split(':');
    assert.deepEqual(segments.slice(0, 3), [
      res.expectedNodeDir,
      res.expectedPnpmDir,
      join(res.fakeHome, '.local', 'bin'),
    ]);
    assert.ok(segments.includes('/opt/go/bin'), '应继承并归一化 /opt/go/bin');
    assert.ok(segments.includes('/opt/custom/bin'), '应继承 /opt/custom/bin');
    assert.equal(segments.filter((item) => item === '/opt/go/bin').length, 1, '重复路径应去重');
    assert.ok(segments.includes('/usr/local/bin') && segments.includes('/usr/bin') && segments.includes('/bin'));
    assert.ok(!segments.some((item) => item.includes('fnm_multishells')), '应过滤 fnm_multishells');
    assert.ok(!segments.some((item) => item.startsWith('/run/user')), '应过滤 /run/user/*');
    assert.ok(!segments.includes('/tmp/ephemeral/bin'), '应过滤用户 PATH 中的 /tmp/*');
    assert.ok(!segments.includes('./relative/bin'), '应过滤相对路径');
    assert.ok(!segments.includes(join(res.fakeHome, '.cargo', 'bin')), '未在用户 PATH 中时不应硬编码 ~/.cargo/bin');
  });

  it('本地编译安装环境：用户 PATH 包含 ~/.cargo/bin 时应保留', () => {
    const res = runInstallInSandbox({
      userPath: ['/opt/custom/cargo-home/.cargo/bin'],
    });
    const segments = res.envLine.slice('Environment=PATH='.length).split(':');
    assert.ok(segments.includes('/opt/custom/cargo-home/.cargo/bin'));
  });

  it('含空格与 % 的路径按 systemd Environment= 语法正确转义并包裹引号', () => {
    const res = runInstallInSandbox({
      userPath: ['/opt/my tools/bin', '/opt/100%/bin', '/opt/hash#dir/bin'],
    });
    assert.ok(res.envLine.startsWith('Environment="PATH='), '含空格路径必须整体加双引号：' + res.envLine);
    assert.ok(res.envLine.endsWith('"'), '含空格路径必须以双引号结尾：' + res.envLine);
    assert.ok(res.envLine.includes(':/opt/my tools/bin:'), '应保留含空格目录');
    assert.ok(res.envLine.includes(':/opt/100%%/bin:'), '应将 % 转义为 %%');
    assert.ok(res.envLine.includes(':/opt/hash#dir/bin:'), '含 # 的路径不应破坏模板渲染');
  });

  it('sync_repository 拉取远端缓存后自动 exec 切换到新版 install.sh（避免旧脚本渲染新模板）', () => {
    const root = mkdtempSync(join(tmpdir(), 'install-reexec-'));
    try {
      const origin = join(root, 'origin-repo');
      const launcher = join(root, 'launcher');
      const assistantHome = join(root, 'assistant-home');
      const marker = join(root, 'reexec.log');

      mkdirSync(join(origin, 'deploy'), { recursive: true });
      mkdirSync(join(launcher, 'deploy'), { recursive: true });
      copyFileSync(join(REPO_ROOT, 'deploy', 'install.sh'), join(launcher, 'deploy', 'install.sh'));
      chmodSync(join(launcher, 'deploy', 'install.sh'), 0o755);

      // 远端仓库里的新版 install.sh 只需记录自己被 exec 调用（带 SKIP_REPO_SYNC=1 与 REEXECED=1）即可证明重载生效。
      writeFileSync(join(origin, 'deploy', 'install.sh'), [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        `printf "REEXEC_OK SKIP=%s REEXECED=%s ARGS=%s\\n" "\${DSH_ASSISTANT_SKIP_REPO_SYNC:-}" "\${DSH_ASSISTANT_REEXECED:-}" "$*" > "${marker}"`,
        'exit 0',
        ''
      ].join('\n'));
      chmodSync(join(origin, 'deploy', 'install.sh'), 0o755);

      execFileSync('git', ['init', '-b', 'main', origin], { stdio: 'ignore' });
      execFileSync('git', ['-C', origin, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
      execFileSync('git', ['-C', origin, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
      execFileSync('git', ['-C', origin, 'add', 'deploy/install.sh'], { stdio: 'ignore' });
      execFileSync('git', ['-C', origin, 'commit', '-m', 'init'], { stdio: 'ignore' });

      const out = execFileSync(
        'bash',
        [join(launcher, 'deploy', 'install.sh'), '--home', assistantHome, '--repo-url', origin, '--ref', 'main'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
      );

      assert.match(out, /切换到同步后的新版安装脚本继续执行/u);
      const recorded = readFileSync(marker, 'utf8').trim();
      assert.match(recorded, /^REEXEC_OK SKIP=1 REEXECED=1 ARGS=--home /u);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
