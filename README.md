# Personal Browser Assistant

让 Codex 等 MCP 客户端在本机 Chrome 中操作已打开的网页。点开 PBS 图标，就能看到各个会话正在操作哪些网页，点击标题即可切回原标签，继续查看已填写的内容。

## 推荐安装增强版 0.4.5

- 不同会话可同时操作不同标签页。并发上限默认 4，可在弹窗中调整为 1–16。
- 受控网页显示会话颜色和编号。可选的自动分组只处理受控标签，保留其他标签的位置。
- 弹窗显示连接状态，连接失效时可直接重连。支持浏览器真实输入、后台截图和按站点授权的网络观察。

需要 Node.js 22+ 和 Chrome 135+。在仓库根目录执行以下命令即可查看扩展目录并启动本机服务。增强版运行只用 Node.js 内置模块。

```powershell
cd enhanced
node src/cli.js extension
node src/cli.js start
```

在 `chrome://extensions` 开启开发者模式，选择“加载已解压的扩展程序”，加载刚才输出的 **`enhanced/extension`** 目录。接着按 [增强版安装与 MCP 配置](enhanced/README.md) 连接客户端。已有旧版安装可参考 [切换与回滚](enhanced/docs/switch.md)。

| 版本 | Chrome 扩展目录 | MCP 启动文件 | 默认本机端口 |
|---|---|---|---|
| [增强版 0.4.5](enhanced/) | `enhanced/extension` | `enhanced/src/cli.js` | 19441 |
| 经典版 0.1.0 | `extension` | `src/cli.js` | 18999 |

两个版本各自使用配套的扩展与本机服务。已有经典版用户可继续使用原路径。配对码、浏览记录、个人配置和表单资料请保存在本机仓库外。

## 经典版 0.1.0

以下命令均在仓库根目录运行。

### 安装与连接

需要 Node.js 22 或更新版本，以及支持加载解压扩展的 Chrome 116 或更新版本。在本仓库根目录运行：

```powershell
npm ci
node src/cli.js extension
```

在需要连接的 Chrome 配置中访问 `chrome://extensions`，打开开发者模式，选择「加载已解压的扩展程序」，再选中命令输出的 `extension` 目录。回到终端执行：

```powershell
npm run doctor
node src/cli.js call tabs '{"action":"list"}'
```

`doctor` 会启动或连接本机桥，并确认扩展是否在线和版本是否一致。断线可先在扩展弹窗中点「重连」。更新源码后请在 `chrome://extensions` 重新加载扩展。需要观察桥接日志时，使用 `node src/cli.js bridge --foreground`。

### 接入 MCP

MCP 服务器使用 stdio。以下是 Codex 的 TOML 配置示例，把路径改成此仓库中 `src/cli.js` 的绝对路径；PowerShell 中可运行 `(Resolve-Path src/cli.js).Path` 获取。

```toml
[mcp_servers.personal-charming]
command = "node"
args = ["C:/projects/personal-browser-assistant/src/cli.js", "mcp", "--client", "codex"]
```

其他 MCP 宿主同样可以用 `node` 启动该入口。测试连接时，可从 `tabs` 列出测试窗口，再用 `snapshot` 查看标签里的控件。`act.verify` 支持在操作结束后逐项核对表单状态。

### 可选的 Jobfill 草稿填写

浏览器功能可独立运行。需要填写网申草稿时，可把 [Jobfill Skill](https://github.com/K0848/jobfill-skill) 安装到本仓库旁边。在两个仓库的父目录执行：

```powershell
git clone https://github.com/K0848/jobfill-skill.git jobfill
```

已有其他安装位置时，把 `JOBFILL_SKILL_ROOT` 设为 Jobfill 仓库的绝对路径。若通过 MCP 使用，把同一个环境变量加到宿主的 MCP 服务配置里。检测到 Jobfill 时，MCP 提供 `jobfill_draft` 工具，参数 `requestFile` 指向用户授权并选定的本机 JSON 请求文件。也可通过以下命令运行：

```powershell
node src/cli.js jobfill --request-file "C:/private/draft-request.json"
```

字段写入后读回核验。网站保存、附件上传和最终投递由用户处理。请求格式和可执行范围见 [Jobfill Skill](https://github.com/K0848/jobfill-skill)。

### 本机数据与权限

- 桥只监听 `127.0.0.1:18999`。扩展使用它所在 Chrome 配置的登录状态。只在希望授予助手控制权限的 Chrome 配置中加载扩展。
- 桥接凭据、操作日志和站点经验默认保存在 `~/.personal-charming`。可通过 `PERSONAL_CHARMING_HOME` 指定仓库外的独立目录，同一安装的 CLI 和 MCP 进程使用同一目录。
- 标签列表、页面快照和部分操作回执可能包含页面地址或个人信息。个人资料与草稿 JSON 保存在版本库外，只把经用户选定的路径提供给工具。

### 验证与来源

运行 `npm test` 验证本地桥、MCP 调用、点击回执和扩展控件核验。测试使用模拟扩展和页面控件。

经典版浏览器实现源于 [huashu-chrome](https://github.com/alchaincyf/huashu-chrome) 1.2.0。原作者署名与 MIT 许可见 [LICENSE.browser-upstream](LICENSE.browser-upstream)。
