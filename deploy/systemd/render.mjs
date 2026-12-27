// 安装与升级共用。同一输入生成相同内容，摘要用于识别安装后的人工编辑。
import {createHash} from 'node:crypto';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const digest = text=>createHash('sha256').update(text).digest('hex');
const marker = '# dsh-assistant managed sha256=';
const escape = value=>{
  if (/[\r\n]/u.test(value)) throw new Error('服务配置不能包含换行');
  return value.replaceAll('%','%%');
};

export function servicePath(nodeDir,pnpmDir,localBin,userPath,pnpmHome) {
  const seen = new Set();
  const out = [];
  const push = (entry, filterVolatile) => {
    if (!entry || !entry.startsWith("/")) return;
    const normalized = entry.length > 1 ? entry.replace(/\/+$/u, "") : entry;
    if (filterVolatile) {
      if (/\/\.codex\/(?:tmp|packages\/standalone\/releases)\//u.test(normalized)) return;
      if (/^\/run\/user(?:\/|$)/u.test(normalized)) return;
      if (/^\/(?:var\/)?tmp(?:\/|$)/u.test(normalized)) return;
      if (/(?:^|\/)fnm_multishells(?:\/|$)/u.test(normalized)) return;
    }
    if (seen.has(normalized)) return;
    seen.add(normalized);
    out.push(normalized);
  };
  // 若 Node 工具目录还带另一份旧 pnpm，确保用安装时选中的那份。
  const shadowed = nodeDir !== pnpmDir && existsSync(nodeDir + "/pnpm");
  if (shadowed) push(pnpmDir, true);
  push(nodeDir, false);
  push(pnpmDir, true);
  push(localBin, false);
  if (pnpmHome) push(pnpmHome + "/bin", true);
  for (const entry of String(userPath || "").split(":")) push(entry, true);
  for (const entry of ["/usr/local/bin", "/usr/bin", "/bin"]) push(entry, false);
  return out.join(':');
}

function assignment(name,value) {
  const pair=name+'='+escape(value);
  return /[\s"'\\]/u.test(pair) ? JSON.stringify(pair) : pair;
}

export function render(templatePath,repoRoot,dshBin,assistantHome,configDir,nodeBinDir,pnpmBinDir,path,pnpmHome,recoveryCli,managedUnit) {
  let content=readFileSync(templatePath,'utf8');
  const servicePathEnv=assignment('PATH',path);
  const pnpmHomeLine=pnpmHome ? 'Environment='+assignment('PNPM_HOME',pnpmHome) : '';
  const recoveryHome = escape(resolve(assistantHome));
  const execArg = value => JSON.stringify(value.replaceAll("$", () => "$$"));
  const serviceExecStart = managedUnit === "1" && recoveryCli
    ? execArg(escape(recoveryCli)) + " run --home " + execArg(recoveryHome)
    : dshBin + " --profile assistant";
  const replacements = [
    ["@REPO_ROOT@", escape(repoRoot)],
    ["@SERVICE_EXEC_START@", serviceExecStart],
    ["@DSH_BIN@", dshBin],
    ["@ASSISTANT_HOME@", escape(assistantHome)],
    ["@DSH_HOME@", escape(assistantHome)],
    ["@CONFIG_DIR@", escape(configDir)],
    ["@NODE_BIN_DIR@", nodeBinDir],
    ["@PNPM_BIN_DIR@", pnpmBinDir],
    ["@SERVICE_PATH_ENV@", servicePathEnv],
    ["@RECOVERY_HOME@", recoveryHome],
    ["@UNGUARDED_WRITER_LIMITS@", ""],
    ["@RECOVERY_HOME_ARG@", execArg(recoveryHome)],
    ["@RECOVERY_CLI_ARG@", execArg(escape(recoveryCli))],
    ["@RECOVERY_HOME_ENV@", JSON.stringify("ASSISTANT_HOME=" + recoveryHome)],
    ["@PNPM_HOME_LINE@", pnpmHomeLine],
  ];
  for (const [token, value] of replacements) {
    content = content.replaceAll(token, () => value);
  }
  return marker+digest(content)+'\n'+content;
}

// 旧版未写摘要。将安装器填入的值还原为占位符，再与发布过的模板逐字核对。
const legacyMain = new Set([
  '4cc03e0fc64ecd011cbcd1ff6e4d3c1dc4cb790def2951fe49998e594ebbe328', // 8ae48a2
  'e69b1ab2f4f9c6035e2687cba131f9e2c2110f80f8fd600ca5a44a02a2b8d4dc', // 5945493
  'd5425882a14ab505bb74dd1090e80b360e98d126fa8f22e82c2a1eb80b275eb0', // d90cb5d
  'a2c4ad7e75c1ea4f0cede7e0e30246f773a1b2694e79a4682edaef34dbb3d0ab', // 2f37d74
]);

function variable(unit,name) {
  const line=unit.split('\n').find(s=>s.startsWith('Environment='+name+'=') || s.startsWith('Environment="'+name+'='));
  if (!line) return '';
  const value=line.slice('Environment='.length);
  return (value.startsWith('"')?JSON.parse(value):value).slice(name.length+1).replaceAll('%%','%');
}

function legacy(template,unit,home,cli,config,path,pnpmHome) {
  const args=JSON.stringify(home)+' '+JSON.stringify(cli);
  if (template==='upgrade-gate.conf') {
    const hash=digest(unit.replace(args,'@RECOVERY_HOME_ARG@ @RECOVERY_CLI_ARG@'));
    return hash==='9a46abca83aebeeac5cd0fb8d1ed506187e1f90f3357186c4bf6282fbf136885' ||
      hash==='b1232065dc4c49bddb517de3cd2cf4e584d7c8f9698a45de931b4ffcc1fbcd22';
  }
  let text=unit.replace('Environment='+assignment('PATH',path)+'\n'+
    (pnpmHome?'Environment='+assignment('PNPM_HOME',pnpmHome):'')+'\n',
    'Environment=@SERVICE_PATH_ENV@\n@PNPM_HOME_LINE@\n');
  if (template!=='dsh-assistant.service') {
    text=text.replace('ConditionDirectoryNotEmpty='+home+'/','ConditionDirectoryNotEmpty=@RECOVERY_HOME@/')
      .replace(JSON.stringify('ASSISTANT_HOME='+home),'@RECOVERY_HOME_ENV@')
      .replace(JSON.stringify(cli),'@RECOVERY_CLI_ARG@');
    return digest(text)===(template.endsWith('-boot.service')
      ?'b3d6fbf4ddd7843bc9f956a34f53992bc934857c81e48f6305f1dd5eddaf46c0'
      :'c5ec1774e7e2a60f946927bd4274fb750147bd26628e9258a9c52ad01be522f5');
  }
  const oldest=text.includes('      dsh 可执行文件的绝对路径');
  const repo=text.match(/^ExecStartPre=(\/.+)\/deploy\/bin\/identity-snapshot\.sh$/mu)?.[1];
  if (!repo) return false;
  const start=oldest?'@DSH_BIN@ --profile assistant':'@SERVICE_EXEC_START@';
  // 安装器也会替换注释中的 DSH_BIN，空值和绝对路径都可能出现。
  const bin=text.match(/^#   (.*?) +(?:旧版兼容占位|dsh 可执行文件的绝对路径)/mu)?.[1];
  if (bin===undefined) return false;
  if (oldest && bin.startsWith('/') && bin.endsWith('/dsh')) {
    text=text.replace('\nExecStart='+bin+' --profile assistant\n','\nExecStart='+start+'\n');
  }
  text=text.replace('时保留 `'+bin+' --profile assistant`','时保留 `@DSH_BIN@ --profile assistant`');
  text=text.replace('ExecStart='+cli+' run --home '+home+'\n','ExecStart='+start+'\n')
    .replaceAll(JSON.stringify(cli)+' run --home '+JSON.stringify(home),start)
    .replace(/^#   .*?( +(?:旧版兼容占位|dsh 可执行文件的绝对路径))/mu,'#   @DSH_BIN@$1')
    .replace(/^#   .* Node 的绝对目录/mu,'#   @NODE_BIN_DIR@ Node 的绝对目录')
    .replace(/^#   .* pnpm 的 bin 目录/mu,'#   @PNPM_BIN_DIR@ pnpm 的 bin 目录')
    .replace('#   '+assignment('PATH',path)+' 渲染后的 PATH','#   @SERVICE_PATH_ENV@ 渲染后的 PATH')
    .replaceAll(repo,'@REPO_ROOT@').replaceAll(config,'@CONFIG_DIR@').replaceAll(home,'@ASSISTANT_HOME@')
    .replace('Description=Personal AI Assistant\n\n','Description=Personal AI Assistant\n@UNGUARDED_WRITER_LIMITS@\n');
  return legacyMain.has(digest(text));
}

export function upgradeUnits(units,home,cli,node,pnpm) {
  const main=units['dsh-assistant.service'];
  if (!main || variable(main,'ASSISTANT_HOME')!==home) throw new Error('主单元未绑定当前实例');
  const file=main.match(/^EnvironmentFile=(\/.+)\/env$/mu)?.[1];
  if (!file) throw new Error('无法确认原环境文件位置');
  const config=file.replaceAll('%%','%');
  const previousPath=variable(main,'PATH');
  const pnpmHome=variable(main,'PNPM_HOME');
  const nodeDir=dirname(node), pnpmDir=dirname(pnpm);
  const path=servicePath(nodeDir,pnpmDir,join(process.env.HOME,'.local/bin'),previousPath,pnpmHome);
  const result={};
  for (const [name,unit] of Object.entries(units)) {
    const template=name.endsWith('50-upgrade-gate.conf')?'upgrade-gate.conf':name;
    if (unit!==null) {
      const body=unit.slice(unit.indexOf('\n')+1);
      if (unit!==marker+digest(body)+'\n'+body && !legacy(template,unit,home,cli,config,previousPath,pnpmHome)) {
        throw new Error(name+' 与项目管理的版本不符，已保留原件。请将人工修改移至独立 drop-in 后重新升级');
      }
    }
    result[name]=render(join(import.meta.dirname,template+'.in'),join(home,'repo'),'',home,config,
      nodeDir,pnpmDir,path,pnpmHome,cli,'1');
  }
  return result;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const [mode,...args]=process.argv.slice(2);
  if (mode==='path') process.stdout.write(servicePath(...args));
  else if (mode==='install') writeFileSync(args[0],render(...args.slice(1)));
  else if (mode==='upgrade') {
    try { process.stdout.write(JSON.stringify(upgradeUnits(JSON.parse(readFileSync(0,'utf8')),...args))); }
    catch (error) { console.error(error instanceof SyntaxError ? '服务配置解析失败' : error.message); process.exitCode=1; }
  } else throw new Error('未知的单元渲染模式');
}
