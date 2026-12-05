# 站点规则（sites/）

本目录是**可选的站点适配扩展位**：通用规则放在 `configs/rules.json`，站点特化规则按需放这里，一站点一个文件。

仓库**默认不附带任何站点规则**——本产品是站点无关的执行框架，具体站点选择器属于使用方的适配内容，不入库。

## 装载方式

在 `config/settings.json` 增加可选字段：

```json
{
  "rulesPath": "extension/configs/rules.json",
  "extraRules": ["extension/configs/sites/<site>.json"]
}
```

合并策略：**同名覆盖、不同名追加**。未配置 `extraRules` 时不影响默认流程。

## 新增站点规则的约定

1. 文件名 `<site>.json`，键名 `<site>-<用途>`。
2. 选择器必须可读，**禁止写入账号、店铺 ID、Token 等身份信息**。
3. 需要登录态与签名的接口调用，通过 `params.headers` / `params.cookieDomain` / `params.signerGlobal` 传入，不写死域名与算法。
4. 文件内可用 `"_doc"` 字段说明目标页面形态（JSON 不支持注释）。
