# PagePilot 开发者说明（README）

> 站点无关的通用浏览器自动化扩展。单源码产出两个版本：**core（轻量）** / **full（完整）**。

## 一、项目结构

```
pagepilot\                    ← 项目根
├── extension\                ← 唯一源码（浏览器"加载已解压"选这一层）
│   ├── manifest.json           ← 运行时清单（= manifest.full.json）
│   ├── manifest.full.json      ← 完整版清单（debugger / sidePanel / options）
│   ├── manifest.core.json      ← 轻量版清单（无 debugger / sidePanel）
│   ├── background.js           ← 后台：策略执行 + 桥轮询 + 热策略 + 传输层钩子
│   ├── sw\                     ← RPC 内核 + 三条传输通道
│   ├── scripts\                ← 运行时下发脚本 + index.json
│   ├── configs\                ← 通用规则（站点规则由使用方自行加入）
│   └── vendor\                 ← 本地打包的前端库
├── bridge\                     ← 本地桥（MCP stdio + HTTP）
├── native-host\                ← Native Messaging 宿主 + 安装脚本
├── installer\                  ← crx 打包 / 注册表安装 / 安装校验
├── sdk\                        ← 调用方示例（Node / Python，零依赖）
├── scripts\                    ← 桥读取的脚本目录（与 extension\scripts 同源）
├── config\                     ← settings.example.json 等
├── docs\                       ← 文档
├── keygen\                     ← 身份私钥（勿提交、勿分发）
├── build-dist.ps1              ← 一键构建 → dist\
└── start-bridge.bat / .sh      ← 启动本地桥
```

## 二、构建与分发

```powershell
powershell -ExecutionPolicy Bypass -File build-dist.ps1     # → dist\pagepilot-core / pagepilot-full
```

- **开发自用**：直接在浏览器加载 `extension\`（改代码点刷新即生效）。
- **分发给同事**：跑上面的构建，分发 `dist\pagepilot-<版本>` 目录。
- `dist\` 与 `extension.crx` 都是**构建产物**，不入库（见 `.gitignore`），随时可重建。
- 分发目录会自动剔除 `sw\selftest-rpc.js` 等自测脚本。

> ⚠️ 改 `build-dist.ps1` 后若中文报错，需重新保存为 **UTF-8 with BOM**。

## 三、两版差异原理

| 能力 | core | full | 依赖 |
|---|---|---|---|
| 采集/执行/签名/Cookie/api_call | ✅ | ✅ | `chrome.scripting` + 页面注入 |
| 传输方式配置（bridge/ws/native） | ✅ | ✅ | options 页 |
| 抓包嗅探 sniff | ❌ | ✅ | `chrome.debugger`（attach 页签网络） |
| 热策略 hot_eval | ❌ | ✅ | `chrome.debugger`（self-attach SW eval） |
| 逆向工作台 reverse.html | ❌ | ✅ | sidePanel |

同一份 `background.js` 通过能力探测区分：

```js
const HAS_DEBUGGER = typeof chrome !== 'undefined' && !!chrome.debugger;
```

- core：无 debugger 权限 → `chrome.debugger` 为 undefined → sniff/热策略在 `runTask` 守卫处返回"需完整版"，**不影响页面采集/执行**。
- full：全部可用。

## 四、主要文件

| 文件 | 作用 |
|---|---|
| `extension/background.js` | 后台：18 个执行策略 + 桥轮询 + 热策略注册 + 传输层钩子 |
| `extension/sw/rpc-core.js` | RPC 内核：规则/脚本/任务表/结果等待（纯插件模式核心） |
| `extension/sw/transport-*.js` | ws / native / hub 三条传输通道 |
| `extension/popup.html/js` | 弹窗：版本徽标 + 桥地址/Token + 入口 |
| `extension/options.html/js` | 设置页：桥配置 + **传输方式切换** |
| `extension/reverse.html/js` | （full）逆向工作台：元素拾取/抓包/重放/签名/存储/探针/代码 |
| `extension/reader.html/js` | 页面阅读模式（正文提取 + 导出） |
| `manifest.full.json` / `manifest.core.json` | 两版清单（同 key → 同 ID，只能装其一） |

## 五、调试要点

1. 改动后：`chrome://extensions/` → PagePilot → 刷新
2. 桥入口是 `bridge/bridge.js`，独立进程（配置 `config/settings.json`，其中路径均为相对项目根）
3. 抓包链路：reverse 页 → background debugger → 结果经消息/桥返回
4. reverse 页可在侧栏（popup「打开逆向工作台（侧边栏）」）或标签页打开
5. 自测：`node bridge/selftest.js`、`node extension/sw/selftest-rpc.js`、`node native-host/selftest-host.js`

## 六、升级与安装

1. 改 `extension\` 源码
2. 升 `manifest.*.json` 的 `version`（同版本号浏览器不会更新）
3. 重新打包：`installer\pack-extension.ps1` → 重跑 `installer\install-extension.ps1`
4. 完全退出浏览器后重启，扩展自动更新

详见 `docs\安装与分发.md`。

## 七、安全注意

- 身份私钥 `keygen\extension-key.pem` 勿提交、勿分发；换 key 会换扩展 ID，已装用户的配置全部失效
- 桥仅监听回环地址，Token 即唯一门禁
- 仓库不得包含任何站点规则、业务数据、凭据（详见 `MEMORY.md` 的内容边界）
