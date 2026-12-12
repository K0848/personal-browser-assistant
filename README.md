<h1 align="center">Personal Browser Assistant</h1>

<p align="center"><strong>让 AI 在你的 Chrome 里做事。遇到登录，你来接手。</strong></p>

<p align="center">
  <img src="https://img.shields.io/badge/PBS-0.5.1-146851" alt="PBS 0.5.1">
  <img src="https://img.shields.io/badge/Chrome-135%2B-245bb0" alt="Chrome 135+">
  <img src="https://img.shields.io/badge/Node.js-22%2B-39764a" alt="Node.js 22+">
  <img src="https://img.shields.io/badge/MCP-stdio-25323d" alt="MCP stdio">
</p>

<p align="center"><a href="#开始使用">安装与连接</a> · <a href="#需要用户协助时">暂停与恢复</a> · <a href="docs/compatibility.md">工具清单与兼容说明</a></p>

> 帮我找广州飞上海的航班，上午到虹桥，要有 20 公斤托运行李。算上机建和燃油一共多少钱？先别下单。

PBS 让接入 MCP 的助手在已有的 Chrome 标签页里查询、筛选、填写并读回结果。你可以继续浏览别的页面，随时从扩展弹窗切回助手正在操作的原标签。

![携程查票实录。PBS 筛选航班并核对行李额，用户通过微信登录后，助手回到原页面核对含税总价。](docs/demo/preview.gif)

[观看高清演示（MP4，约 31 秒）](https://raw.githubusercontent.com/K0848/personal-browser-assistant/main/docs/demo/pbs-ctrip.mp4)

携程要求登录时，PBS 弹出协助卡片。用户用微信完成登录后，助手回到原标签页，核对票价和税费，停在乘机人填写页。全程未提交订单、未付款。

*画面取自真实 Chrome 操作，经过剪辑和加速。登录码与个人信息已隐藏，价格以查询时为准。*

| 你想做的事 | PBS 怎么做 | 你保留的控制 |
|---|---|---|
| 同时查资料、填表单 | 不同会话在不同标签页并行，默认并发 4 | 通过会话编号和颜色定位原网页 |
| 遇到登录 | 先看是否已有登录标志，有快捷入口时优先提示 | 你来确认账号和授权，也可以指定扫码登录 |
| 离开一会儿再回来 | 等待超时后暂停，保留原标签 | 回原对话说“继续”，先看最新页面再决定下一步 |
| 确认真的填好了 | 对照快照和操作回执读回字段值 | 保存、提交、支付仍要分别核对网站结果 |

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

从快照中选定字段，填写后读取网页上的实际值。工具栏弹窗只列出当前受控网页。点击标题可切回原标签，下方有四项设置。

| 设置 | 默认值 | 作用 |
|---|---|---|
| 控制标记 | 开启 | 在受控页显示彩色边框、呼吸灯和右下角会话标记。 |
| 自动分组 | 关闭 | 仅将受控标签加入相应的 PBS 组。相邻的同会话标签可合并，隔着普通网页时就地分组，保留其他标签位置。 |
| 并发上限 | 4 | 范围 1–16。不同会话可并行操作不同标签，并发越高，越占 CPU 和内存。 |
| 自动同意基础协议 | 关闭 | 允许助手勾选登录、注册必需的服务协议及隐私政策。 |

开关保存在当前浏览器配置中。打开开关或浏览页面本身不会勾选协议。助手在受控页执行勾选时，PBS 会重新核对登录或注册场景、必选条件和整条协议文案。不能确认用途、包含营销订阅、数据共享或扣款授权时，仍需用户处理。关闭开关不会撤销已完成的选择。

在 Chrome 中右键点击 PBS 图标，选择“选项”可打开连接控制台，暂停已选用的网页，再从目标页的扩展弹窗恢复。需要停用某个网站，或单独开启网络观察、同源 POST、文件下载、跨域嵌入页表单时，打开控制台的“管理网站设置”，输入网站地址并保存。列表中的“恢复默认设置”会删除该网站的例外。需要沿用个人网站经验时，可将 `PBS_LEGACY_NOTES` 指向原有的按域名保存 Markdown 的目录，新笔记写入新版的个人状态目录。

## 需要用户协助时

PBS 只在受控页的主文档检测登录、注册和密码输入。识别到相关表单时，网页右下角会出现协助卡片，工具栏弹窗会把需要处理的网页排在前面。点击网页标题可切回原标签。普通导航栏中的“登录”链接不会触发提醒。跨域内嵌登录框和部分自定义表单可能需要助手主动发起协助。

卡片里的“回复助手”是选填的对话框。比如看到微信入口时，可以写“可以通过微信登录”并点“发送回复”。这句话只用于告诉当前助手下一步怎么做，不会填进网页。也可以直接在网站完成操作。密码、验证码、证件号及支付信息请只在原网站输入。

如果网站已经显示会员标志或“退出登录”，助手会收到提示，先核对目标页。确实需要登录时，PBS 优先提示可用的快捷登录，再考虑微信、扫码或验证码。能明确识别为切换登录面板的控件时，助手可以先切换。遇到多个账号、登录确认或授权，请本人在网站上操作。已经进入微信扫码页时，PBS 会保留你的选择。

输入框里有灰色建议时，按 `Tab` 即可采纳，编辑后点“发送回复”才会发给助手。可用入口变化时，建议随之更新，已输入的文字会保留。已有文字、没有建议或按 `Shift+Tab` 时，焦点正常移动。助手也可以在 `ask` 中通过 `suggestion` 指定建议。

| 正在等你 | 已经超时 |
|---|---|
| <img src="docs/demo/ask.png" width="336" alt="等待协助的页面卡片，提供回复框和自行处理按钮"> | <img src="docs/demo/paused.png" width="336" alt="等待登录超时的暂停卡片，提示回原对话继续"> |

*两张卡片来自隔离浏览器中的真实扩展，使用示例网站演示。*

- **及时回复**。助手在等待时，回复会随当前工具结果返回。它应先看清你提出的要求，再核对网站入口。
- **自行处理**。在网站完成登录或验证。弹窗关闭后助手需要再看网页，单凭弹窗消失无法确认登录成功。
- **稍后继续**。默认等待上限为 40 秒。到期后失效的输入框会收起，工具向助手返回暂停原因和原标签编号。完成操作后回原对话说“继续”。仍在原文档时先取新快照；若已跳转，先列出标签、核对目标地址并重新选页。
- **没有正在等待的调用**。网页主动弹出的卡片可能先于工具请求出现。已发送的建议只在该页面内存中暂存，最长 5 分钟。按提示回原对话说“继续读取 PBS 回复”。不要刷新、关闭或转交这个页面。

```mermaid
flowchart LR
  A[AI 对话] <--> B[本机 MCP 服务]
  B <--> C[本机桥接]
  C <--> D[Chrome 扩展]
  D <--> E[受控标签页]
  E --> F{需要你协助}
  F -->|等待期内| G[回复建议或自行处理]
  F -->|超时| H[任务暂停]
  H -->|原对话说继续| I[重新核对页面]
  G --> I
```

### 实验功能 · 通知原对话

仅当原对话所在的 Codex App Server **已经提供可信的本机共享接口**，且允许 PBS 发起后续轮次时，才在该宿主的 PBS 服务配置中指定 `PBS_CODEX_APP_SERVER`。例如下方端口仅作示例，须替换为实际端口。

```toml
[mcp_servers.personal-charming.env]
PBS_CODEX_APP_SERVER = "ws://127.0.0.1:4500"
```

需要重启对应的 MCP 服务。此配置只连接指定的本机回环地址，默认不启用。不要为此把服务开放到局域网或公网。仅有桌面客户端的标准输入输出连接时，另开一个服务不能接管原对话。此时保留当前调用内的协助和手动接续。

启用后，主动发送回复可能启动新的模型轮次并消耗额度。PBS 只发送带原标签和请求编号的读取提示，回复内容在助手实际取回时进入对话。“已通知原会话”代表宿主接受请求，不能证明助手已读或任务已完成。限制和验证方法见[接续说明](docs/compatibility.md#网页回复与原对话接续)。

助手收到建议后，需要重新核对页面、选择对应入口。扫码、授权等操作仍由用户完成。回复本身不代表登录成功，也不授权付款或提交订单。

## 网申草稿

此功能可选。另行安装 [Jobfill Skill](https://github.com/K0848/jobfill-skill)，将 MCP 宿主的 `JOBFILL_SKILL_ROOT` 指向包含 `tools/jobfill-batch-cli.js` 的安装目录。在 MCP 中调用 `jobfill_draft` 并传入用户选定的请求文件绝对路径，或运行 `node src/cli.js jobfill --request-file <绝对路径>`。个人资料和请求文件放在仓库外。报告包含 `items`、`summary` 和 `stopReason`。填写草稿、保存和最终投递分别以实际回执为准。

## 验证

`npm test` 运行本地测试。0.5.1 在 Windows 上配合 Jobfill 跑通 73 项测试。没有安装 Jobfill 时会跳过依赖它的测试。PBS 本身仅依赖 Node 内置模块和 Chrome 扩展 API。

真实浏览器验收使用临时配置、随机本机端口和合成表单。在装有 Playwright 及配套 Chrome for Testing 的环境中执行下列 PowerShell 命令。若 Playwright 位于项目外，可用 `PBS_PLAYWRIGHT_MODULE` 指向其入口文件，`PBS_CHROMIUM_PATH` 指向配套的浏览器可执行文件。

```powershell
node tests/assistance-smoke.mjs
node tests/browser-smoke.mjs
```

若同时验收 Jobfill 客户端连接，在运行上述浏览器测试前将 `PBS_JOBFILL_ADAPTER` 设为本机 Jobfill 的 `tools/browser-bridge.js` 绝对路径。测试会通过该适配器列出已授权的样例网页。

未安装 Jobfill 时，测试覆盖 23 个基础工具。设置 `JOBFILL_SKILL_ROOT` 后还会验证网申草稿入口。需指定 PBS 传输适配器时设置 `PBS_JOBFILL_LOCAL_TRANSPORT=1`。测试材料为临时生成的合成资料。

## 来源与许可

项目早期版本基于 [huashu-chrome](https://github.com/alchaincyf/huashu-chrome) 1.2.0。原作者署名与 MIT 许可见 [LICENSE.browser-upstream](LICENSE.browser-upstream)。
