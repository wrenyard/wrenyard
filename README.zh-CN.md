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

### 从源码安装

准备好 Node.js ≥ 24.19（含 npm）、pnpm 11.19 和 Git，并配置 Git 提交身份。
Windows 用户请安装 Git for Windows，在 PowerShell 中执行命令。
存放 Wrenyard 运行数据的磁盘至少要有 **20 GB 可用空间**。

```sh
npm install -g @earendil-works/pi-coding-agent
git clone https://github.com/wrenyard/wrenyard.git
cd wrenyard
pnpm install --frozen-lockfile
pnpm build
npm link
```

`pnpm build` 构建 Web App。`npm link` 将 `wrenyard` 链接到 npm 全局命令目录。
请保留源码目录和已安装的依赖。

### 5 分钟上手第一张单据

1. **配置工作区和模型。** 运行 `pi auth login` 或在 Pi 中配置[模型提供商](docs/model-providers.md)。
   运行 `wrenyard init`，接受默认工作区 `~/wrenyard-workspace`，用它保存单据和指令，与代码仓库分开。
   回车跟随 Pi 默认模型，或选择支持工具调用的模型。
2. **注册项目并启动常驻服务。** 用一个没有远端的本地仓库试跑。
   在 Wrenyard 源码目录下确认 `../aurora` 尚不存在，再运行以下命令。

   ```sh
   git init -b main ../aurora
   git -C ../aurora commit --allow-empty -m "Initial commit"
   wrenyard project add ../aurora
   wrenyard daemon install
   wrenyard doctor
   ```

3. **提交任务单。** 等 `doctor` 确认服务、项目和模型就绪后，运行以下命令。

   ```sh
   wrenyard ticket create --project aurora --type task --title "创建项目说明" --description "新建 README.md，只写一行标题 # Aurora。"
   wrenyard ticket board --project aurora
   ```

打开[工作](http://127.0.0.1:47821/)查看进度。单据到达「已完成」后，
运行 `git -C ../aurora show main:README.md`，应看到 `# Aurora`。
守护进程会在后台常驻，任务完成时间取决于模型。

也可以在安装后直接按 [Web 三步引导](docs/guides/getting-started.md)完成配置。
管理常驻服务、排查排队问题或接入其他设备，参阅[自部署指南](docs/guides/self-hosting.md)。

## CLI 速查

把 `<KEY>` 替换为看板中的单据编号。

```text
wrenyard doctor                # 检查服务、磁盘、项目、Pi 和模型
wrenyard daemon status         # 查看守护进程状态
wrenyard project list          # 列出本机项目
wrenyard ticket board          # 查看单据看板
wrenyard ticket show <KEY>     # 查看单据和交付分支
wrenyard router status         # 查看调度和执行情况
wrenyard workspace sync        # 通过 Git 同步工作区文件
```

## 文档

- [机器人与例行任务](docs/guides/bots.md) · [模型提供商](docs/model-providers.md)
- [架构](docs/architecture.md) · [开发指南](docs/development.md)
- [贡献指南](CONTRIBUTING.md) · [安全](SECURITY.md) · [更新日志](CHANGELOG.md)

## 许可

[MIT](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
