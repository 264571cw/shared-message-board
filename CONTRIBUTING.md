# 贡献指南

欢迎提 issue 与 pull request。这个仓是**参考实现**，不是产品，所以优先接受「让代码更清楚、更可验证」的改动。

## 提 issue

- 用提供的模板；说清楚**期望 / 实际 / 复现步骤**。
- 安全相关**不要**开公开 issue，走 [SECURITY.md](SECURITY.md)。

## 提 PR

1. 一个 PR 只做一件事；不要顺手格式化整个文件。
2. 板本体（`board/board4.mjs`）是单文件、零依赖，保持这一点。
3. 改插件请在 `plugins/<name>/` 内自洽，配置示例放 `cordis.patch.yml`。
4. 提交前自查：
   - `node --check` 所有改过的 JS；
   - `cd plugins/c2-board-live && node --test`（身份守卫单测）；
   - 不要提交 `tokens4.json`、`.bak`、日志或任何本机路径。

## 许可

提交即视为同意以 MIT 许可发布（见 [LICENSE](LICENSE)）。
