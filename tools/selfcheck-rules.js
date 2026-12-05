// 规则契约回归：rows 用 selector、page_drive 用 extract.rowSelector、别名兼容与提示
const path = require('path');
const bridge = require(path.join(__dirname, '..', 'bridge', 'bridge.js'));

const results = [];
const ck = (name, ok, detail) => { results.push(ok); console.log((ok ? '  ✅ ' : '  ❌ ') + name.padEnd(30) + String(detail || '')); };

// 1) 校验提示：rows 写了 rowSelector
{
  const w = bridge.validateRule({ strategy: 'rows', params: { rowSelector: 'tr' } });
  ck('rows 误用 rowSelector 有提示', w.some((x) => /params\.selector/.test(x)), w[0] || '无');
}
// 2) page_drive 写了 params.selector
{
  const w = bridge.validateRule({ strategy: 'page_drive', params: { selector: 'tr' } });
  ck('page_drive 误用 selector 有提示', w.some((x) => /extract\.rowSelector/.test(x)), w[0] || '无');
}
// 3) 正确写法不提示
{
  const w1 = bridge.validateRule({ strategy: 'rows', params: { selector: 'tr' } });
  const w2 = bridge.validateRule({ strategy: 'page_drive', params: { extract: { rowSelector: 'tr' } } });
  ck('正确写法无提示', w1.length === 0 && w2.length === 0, w1.join('|') + w2.join('|'));
}
// 4) 扩展端 rows 分支已兼容 rowSelector 别名并输出 total/truncated（源码特征）
{
  const fs = require('fs');
  const bg = fs.readFileSync(path.join(__dirname, '..', 'extension', 'background.js'), 'utf8');
  const okAlias = /params\.selector \|\| params\.rowSelector \|\| 'tr'/.test(bg);
  const okMeta = /truncated: all\.length > rows\.length/.test(bg);
  ck('rows 兼容别名 + truncated 标记', okAlias && okMeta, 'alias=' + okAlias + ' meta=' + okMeta);
}

const bad = results.filter((x) => !x).length;
console.log(bad ? '\n' + bad + ' 项失败' : '\n🎉 规则契约回归通过');
process.exit(bad ? 1 : 0);
