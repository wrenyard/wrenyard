<div align="center">

<img src="apps/web/web-public/icon-192.png" width="96" alt="" />

# 啾啾工坊 Wrenyard

**本地优先的 AI 编程工作台，用单据驱动智能体执行任务。**

在本机[启动守护进程](#快速开始)，提交一张写明目标和验收条件的单据。
执行期间可以关掉浏览器，稍后用手机查看代码改动和测试结果。

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%E2%89%A524.19-green.svg)](package.json)

[English](README.md) · [文档](docs/README.md) · [自部署指南](docs/guides/self-hosting.md)

</div>

## 核心能力

- **在隔离的 Git worktree 中执行单据。** 用 `worktree.pool` 复用工作树，
  用 `worktree.prewarm` 声明需要预热的缓存目录。文件系统支持时，
  Wrenyard 通过写时复制（CoW）克隆缓存。验收通过后，改动合入本地分支。
- **用 Web App 或安装后的 PWA 跟进工作。** 在「工作」跟踪单据，
  在「项目」查看仓库，在「频道」和机器人讨论。
  三个视图都适配桌面和移动端。
- **通过自托管 Mesh 连接多台设备。** 依次尝试本机、局域网、公网直连和
  Mesh 网关转发。每份工作区由一个守护进程统一管理 Git 同步，
  运行 `wrenyard workspace sync` 可立即同步。
- **按项目授权机器人。** 后台调查（`agent`）和跨频道发消息（`message`）
  可独立开关。通过 Telegram 或企业微信接入时，
  机器人沿用同一套权限。

## 快速开始

安装 Git、Node.js ≥ 24.19、pnpm 11.19 和 [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)。
在 macOS 或 Linux 终端中运行以下命令。

```sh
git clone https://github.com/wrenyard/wrenyard.git
cd wrenyard
pnpm install --frozen-lockfile
pnpm pack:rsi
export PATH="$PWD/release/rsi/wrenyard:$PATH"
wrenyard daemon run
```

在 Windows 上安装 Git for Windows，使用 PowerShell 执行前四行，
再运行 `.\release\rsi\wrenyard\wrenyard.cmd daemon run`。

打开 [127.0.0.1:47821](http://127.0.0.1:47821/)。
按照[上手指南](docs/guides/getting-started.md)选择工作区、
连接模型端点并交付第一张单据。

如需常驻运行、远程访问或接入第二台设备，
参阅[自部署指南](docs/guides/self-hosting.md)。

## CLI 速查

在另一个终端中将启动器目录加入 `PATH`。
把 `<KEY>` 替换为看板中的单据编号。

```text
wrenyard doctor                # 检查安装和 Pi 运行环境
wrenyard daemon status         # 查看守护进程状态
wrenyard project list          # 列出本机项目
wrenyard ticket board          # 查看单据看板
wrenyard ticket show <KEY>     # 查看单据和交付分支
wrenyard router status         # 查看调度和执行情况
wrenyard workspace sync        # 通过 Git 同步工作区文件
```

## 文档

- [机器人与例行任务](docs/guides/bots.md) · [模型端点](docs/model-providers.md)
- [架构](docs/architecture.md) · [开发指南](docs/development.md)
- [贡献指南](CONTRIBUTING.md) · [安全](SECURITY.md) · [更新日志](CHANGELOG.md)

## 许可

[MIT](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
