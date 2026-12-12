# Personal Browser Assistant

当前版本 **0.4.6**。

Personal Browser Assistant（PBS）让本机 MCP 客户端在后台选用 Chrome 的普通 HTTP(S) 网页，读取页面、填写表单并回读结果。点击扩展图标可查看受控网页和正在执行的操作，点击列表中的网页即可切回原标签。

项目包含独立实现的本机中继、MCP 服务和 Chrome 扩展。普通安装提供 23 个 MCP 工具，检测到 Jobfill 时提供第 24 个工具 `jobfill_draft`。PBS 支持后台截图、浏览器可信输入和网络响应观察。在允许调试的普通网页上，顶层页面的单次点击、文本输入和导航键默认优先使用浏览器真实输入。关闭本站真实输入或显式传入 `real: false` 可使用普通页面操作。工具清单与已验收范围见 [兼容说明](docs/compatibility.md)。

## 开始使用

需要 Node.js 22 或更新版本、Chrome 135 或更新版本。以下命令均在仓库根目录执行。运行只需 Node.js 内置模块，可直接加载扩展源码。

```powershell
node src/cli.js extension
node src/cli.js start
```

1. 打开 `chrome://extensions` 并开启开发者模式。
2. 点击“加载已解压的扩展程序”，选择第一条命令输出的 `extension` 目录。核对扩展名“Personal Browser Assistant”和 Chrome 列出的网站访问、调试等权限。需要页面脚本或 Jobfill 时，在扩展详情页开启“允许用户脚本”。
3. Windows 默认自动连接。其他平台或自动连接受限时，执行 `node src/cli.js pair`，右键 PBS 图标，进入“选项 → 手动连接”，粘贴扩展配对码。配对码只在本机使用，切勿贴到对话、截图或问题报告中。
4. 运行 `node src/cli.js doctor`，确认 `relay.extensionOnline` 为 `true`。弹窗显示“已就绪”时，扩展已经连通本机服务，可以直接让 Codex 操作网页。
5. 新安装可将下列配置加到 MCP 宿主，替换为 `src/cli.js` 的实际绝对路径。PowerShell 可通过 `(Resolve-Path src/cli.js).Path` 获取路径。需要更换安装路径时可参考 [切换与回滚](docs/switch.md)。

```toml
[mcp_servers.personal-charming]
command = "node"
args = ["C:/projects/personal-browser-assistant/src/cli.js", "mcp", "--client", "codex"]
```

重新启动 MCP 客户端，打开一个普通测试网页并让客户端列出标签页。首次调用成功后，保持客户端连接，弹窗会显示“已连接”。选用网页后，弹窗才会显示相应的标题和会话编号。

## 从旧版本升级

0.4.6 起，Windows 本机自动连接支持卸载后重装。请先停用旧扩展，再从当前安装目录加载。桥接会给原实例留出 12 秒恢复时间。若提示绑定冲突，确认其他 Chrome 配置中的 PBS 已停用、任务已结束，再点“重新连接”。请使用更新后的桥接和扩展。

扩展和服务都从仓库根目录启动。如果之前从子目录安装，先结束当前任务、停用旧扩展，再加载根目录下的 `extension`，同时把 MCP 启动路径改为根目录下的 `src/cli.js`。已有配置指向这两个路径时可沿用。

从 0.1.0 升级时，请按安装步骤重新连接并确认 Chrome 权限。扩展标识可能变化，请重新核对网站例外和开关设置。

## 连接与本机数据

服务默认监听 `127.0.0.1:19441`。配对凭据、连接信息和站点笔记保存在用户主目录的 `.pbs-independent` 中，可通过 `PBS_HOME` 指定仓库外的其他目录。页面标题、地址、截图与操作回执可能包含个人信息。请只连接信任的 MCP 客户端，在分享诊断信息前检查并隐藏个人路径及网页内容。

更新后，在没有进行中任务时先运行 `node src/cli.js stop`，再运行 `node src/cli.js start`，到 Chrome 扩展管理页重新加载扩展并重启客户端。重载会清除临时认领，继续操作前请重新选页。

## 第一次填写

先调用 `tabs`，参数为 `{"action":"list"}`。从结果中取得目标标签页的编号和完整地址。下面的编号、地址与字段只是示例。

| 工具 | 参数示例 |
|---|---|
| `tabs` | `{"action":"select","tabId":12,"expectedUrl":"https://example.org/form"}` |
| `snapshot` | `{"tabId":12}` |
| `fill` | `{"tabId":12,"fields":[{"selector":"#display-name","value":"Ada"}]}` |

从快照中选定字段，填写后读取页面上的实际值。弹窗只列出当前受控网页，点击标题可切回原标签。可直接调整三项设置。

| 设置 | 默认值 | 作用 |
|---|---|---|
| 控制标记 | 开启 | 在受控页显示彩色边框、呼吸灯和右下角会话标记。 |
| 自动分组 | 关闭 | 仅将受控标签加入相应的 PBS 组。相邻的同会话标签可合并，隔着普通网页时就地分组，保留其他标签位置。 |
| 并发上限 | 4 | 范围 1–16。不同会话可并行操作不同标签，并发越高，越占 CPU 和内存。 |

在 Chrome 中右键点击 PBS 图标，选择“选项”可打开连接控制台，暂停已选用的网页，再从目标页的扩展弹窗恢复。需要停用某个网站，或单独开启网络观察、同源 POST、文件下载、跨域嵌入页表单时，打开控制台的“管理网站设置”，输入网站地址并保存。列表中的“恢复默认设置”会删除该网站的例外。需要沿用个人网站经验时，可将 `PBS_LEGACY_NOTES` 指向原有的按域名保存 Markdown 的目录，新笔记写入新版的个人状态目录。

## 网申草稿

此功能可选。另行安装 [Jobfill Skill](https://github.com/K0848/jobfill-skill)，将 MCP 宿主的 `JOBFILL_SKILL_ROOT` 指向包含 `tools/jobfill-batch-cli.js` 的安装目录。在 MCP 中调用 `jobfill_draft` 并传入用户选定的请求文件绝对路径，或运行 `node src/cli.js jobfill --request-file <绝对路径>`。个人资料和请求文件放在仓库外。报告包含 `items`、`summary` 和 `stopReason`。填写草稿、保存和最终投递分别以实际回执为准。

## 验证

`npm test` 运行本地测试。常规运行仅需 Node 内置模块和 Chrome 扩展 API。

真实浏览器验收使用临时配置、随机本机端口和合成表单。在装有 Playwright 及配套 Chrome for Testing 的环境中执行下列 PowerShell 命令。若 Playwright 位于项目外，可用 `PBS_PLAYWRIGHT_MODULE` 指向其入口文件，`PBS_CHROMIUM_PATH` 指向配套的浏览器可执行文件。

```powershell
node tests/browser-smoke.mjs
```

若同时验收 Jobfill 客户端连接，在运行上述浏览器测试前将 `PBS_JOBFILL_ADAPTER` 设为本机 Jobfill 的 `tools/browser-bridge.js` 绝对路径。测试会通过该适配器列出已授权的样例网页。

未安装 Jobfill 时，测试覆盖 23 个基础工具。设置 `JOBFILL_SKILL_ROOT` 后还会验证网申草稿入口。需指定 PBS 传输适配器时设置 `PBS_JOBFILL_LOCAL_TRANSPORT=1`。测试材料为临时生成的合成资料。

## 来源与许可

项目早期版本基于 [huashu-chrome](https://github.com/alchaincyf/huashu-chrome) 1.2.0。原作者署名与 MIT 许可见 [LICENSE.browser-upstream](LICENSE.browser-upstream)。
