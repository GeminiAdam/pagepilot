// 探测 PagePilot 在 Chrome/Edge 各 profile 中的安装状态
const fs = require('fs');
const os = require('os');
const path = require('path');
const ID = 'eocgcngjmophgbapmcicadngnlmehijf';
const LOC = { 1: 'INTERNAL', 2: 'EXTERNAL_PREF', 3: 'EXTERNAL_REGISTRY', 4: 'UNPACKED', 5: 'COMPONENT', 8: 'COMMAND_LINE', 9: 'EXTERNAL_POLICY' };

// disable_reasons 是位掩码，直接打印数字没法用，这里翻成人话
const DISABLE_REASONS = {
  1: '用户手动禁用',
  2: '权限增加待确认',
  4: '需要重新加载',
  8: '系统要求不满足',
  16: '侧载清理（旧版策略）',
  32: '同步来源未知',
  64: '被策略禁用',
  256: '来源未验证（非 Web Store 安装，Chrome 会自动关闭）',
  512: '远程安装被阻止',
  2048: '策略要求更新版本',
  4096: '需要家长批准',
  8192: '被策略列在黑名单',
  16384: '扩展文件损坏',
};
function whyDisabled(raw) {
  const mask = Number(raw) || 0; // 该字段可能是字符串 "0"
  if (!mask) return '无（未禁用）';
  const out = [];
  for (const [bit, text] of Object.entries(DISABLE_REASONS)) {
    if (mask & Number(bit)) out.push(text);
  }
  return out.length ? out.join(' + ') : '未知原因（0x' + Number(mask).toString(16) + '）';
}

// 三平台各自的 User Data 根目录（注册表安装方式只有 Windows 有，但状态探测本身哪都能跑）
function userDataDir(browser) {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return browser === 'Chrome'
      ? path.join(base, 'Google', 'Chrome', 'User Data')
      : path.join(base, 'Microsoft', 'Edge', 'User Data');
  }
  if (process.platform === 'darwin') {
    const base = path.join(home, 'Library', 'Application Support');
    return browser === 'Chrome' ? path.join(base, 'Google', 'Chrome') : path.join(base, 'Microsoft Edge');
  }
  const base = path.join(home, '.config');
  return browser === 'Chrome' ? path.join(base, 'google-chrome') : path.join(base, 'microsoft-edge');
}

const roots = [
  ['Chrome', userDataDir('Chrome')],
  ['Edge', userDataDir('Edge')],
];
if (!roots.some(([, base]) => fs.existsSync(base))) {
  console.log('未找到 Chrome / Edge 的用户数据目录（当前平台: ' + process.platform + '）');
  console.log('可尝试的路径：');
  for (const [name, base] of roots) console.log('  ' + name + ': ' + base);
  process.exit(0);
}
let found = false;
for (const [name, base] of roots) {
  if (!fs.existsSync(base)) continue;
  for (const prof of fs.readdirSync(base)) {
    for (const f of ['Secure Preferences', 'Preferences']) {
      const fp = path.join(base, prof, f);
      if (!fs.existsSync(fp)) continue;
      let j;
      try { j = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch (e) { continue; }
      const e = j.extensions && j.extensions.settings && j.extensions.settings[ID];
      if (!e) continue;
      found = true;
      console.log(`${name} / ${prof} / ${f}`);
      console.log(`   location=${e.location} (${LOC[e.location] || '?'})  version=${(e.manifest && e.manifest.version) || '?'}  from_webstore=${e.from_webstore}`);
      console.log(`   禁用原因: ${whyDisabled(e.disable_reasons)}`);
      console.log(`   path=${e.path || '(由 crx 安装)'}`);
    }
  }
}
if (!found) console.log('未在任何 profile 中发现 PagePilot 扩展（可能浏览器尚未重启，或已删除）');
