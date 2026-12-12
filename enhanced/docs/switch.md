# 在本机切换浏览器助手

## Windows 同时切换 Codex 和网申

以下命令均在 `enhanced` 目录执行。只需切换 MCP 时，可直接看下文的“核对并切换 Codex”。同时使用 Jobfill 时，先按 [安装说明](../README.md) 加载增强版扩展，再运行下面的联动工具，核对 Codex MCP 启动路径和 Jobfill 环境变量。

```powershell
$jobfill = (Resolve-Path '实际网申项目目录').Path
.\scripts\switch-windows.ps1 -Mode Preview -JobfillRoot $jobfill
.\scripts\switch-windows.ps1 -Mode Use -JobfillRoot $jobfill
```

如需同步已有 Skill 中的 PBS 安装目录，在 Preview 和 Use 两条命令中都显式添加 `-SkillFile <SKILL.md 的绝对路径>`。省略此参数时不会查找或修改任何 Skill 文件。默认只在新版扩展已连通时才允许应用。应用后完全退出并重新打开 Codex，使新进程继承用户环境。先在普通测试网页执行一次快照和填表读回，再处理真实申请。需要切回时执行下列命令。

```powershell
.\scripts\switch-windows.ps1 -Mode Restore
```

下面的低层命令适用于只检查或切换单个入口。已使用上述联动工具的安装，使用同一个工具的 Restore 模式回滚。

准备 Node.js 22 或更高版本和支持扩展的桌面 Chrome。从本项目根目录运行下列命令。启动器、传输模块和扩展都位于这个目录，换电脑时可重新选择安装位置。

## 先确认独立助手能连接 Chrome

1. 在 Chrome 的扩展管理页开启开发者模式，点击“加载已解压的扩展程序”，直接选中本项目的 `extension` 目录。
2. Windows 上可直接运行联动工具的 Use 模式，或用 `node src/cli.js start` 提前启动。PBS 会为当前 Windows 用户登记 Chrome 本机通信入口，核对扩展 ID 后自动连接。升级已加载的扩展时，在 Chrome 扩展管理页点一次重新加载，并核对 Chrome 的权限提示。
3. 运行 `node src/cli.js doctor`。`relay.extensionOnline` 为 `true` 且 `relay.extensionConnection` 为 `native` 表示自动连接成功。打开一张普通测试网页，在浏览器助手中列出并选定它。运行页面脚本和 Jobfill 时，在扩展详情页开启“允许用户脚本”。升级会沿用已保存的网站例外和全局开关；若测试页未列出，检查该页弹窗、控制台的网站设置和 Chrome 的站点访问设置。

默认端口为 19441，状态目录为用户主目录下的 `.pbs-independent`。本机通信仅向登记目录对应的扩展提供扩展侧凭据。非 Windows 系统或企业策略禁止本机通信时，可使用控制台的“手动连接”，运行 `node src/cli.js pair` 获取配对码。隔离演练可使用临时 `PBS_HOME` 和 `PBS_PORT`，指定 `PBS_NATIVE_CONNECT=off` 可禁用本机入口登记。

## 核对并切换 Codex

在 PowerShell 设置本次要检查的 **具体配置文件** 和旧安装目录。将示例占位符换成本机路径。如果配置中的 MCP 名称不同，在下列各命令上添加 `--server <实际名称>`。

```powershell
$configFile = 'C:\实际目录\config.toml'
$oldRoot = 'D:\实际目录\旧浏览器助手'
$newRoot = (Resolve-Path .).Path
node src/cli.js doctor --config $configFile
node src/cli.js switch --config $configFile --from-root $oldRoot --to-root $newRoot
```

预览会显示表名、原路径和新路径。确认正确后再运行下面两条，重新启动使用该 MCP 的 Codex 客户端，并在新会话验证能列出目标测试网页。

```powershell
node src/cli.js switch --config $configFile --from-root $oldRoot --to-root $newRoot --apply
node src/cli.js doctor --config $configFile
```

工具支持 Node 启动的两种配置，`args` 可以写成 `[<入口>, "mcp"]`，也可以写成 `[<入口>, "mcp", "--client", "codex"]`。切换时先核对旧入口和目标文件，再只修改入口路径，按原表名回读。若启动命令或 TOML 表无法唯一识别，工具会返回错误。

## 对接已有 Jobfill

`JOBFILL_SKILL_ROOT` 指向已安装的 [Jobfill](https://github.com/K0848/jobfill-skill) 根目录，根目录里应有 `tools/jobfill-batch-cli.js`。网申资料及请求文件由使用者在本机提供。独立 CLI 支持以下方式。

```powershell
$env:JOBFILL_SKILL_ROOT = 'D:\实际目录\jobfill'
node src/cli.js jobfill --request-file 'D:\实际目录\本次请求.json'
```

若旧流程直接启动 Jobfill 自带的 CLI，先在**启动该流程的同一 PowerShell** 运行以下命令。切换脚本只修改当前进程及其后续子进程的环境；已运行的 Codex 或终端需要重新启动，才能继承这组变量。

```powershell
& .\scripts\use-jobfill.ps1 Use
node src/cli.js doctor --config $configFile
node "$env:JOBFILL_SKILL_ROOT\tools\jobfill-batch-cli.js" --request-file 'D:\实际目录\本次请求.json'
```

`doctor` 的 `jobfill.rootMatches` 对应 `PERSONAL_CHARMING_ROOT`，`bridgeMatches` 对应 `JOBFILL_BRIDGE_MODULE`。前者用于加载兼容客户端，后者为支持该变量的 Jobfill CLI 指定传输模块。两者均应指向同一份增强版安装。用 `runtimeEntryExists` 核对本机 Jobfill 入口。命令输出的 `stopReason`、逐字段读回和页面授权状态决定本次实际完成范围。

## 回滚

在此前执行 `Use` 的 PowerShell 恢复旧值。若此前设置过 `JOBFILL_SKILL_ROOT`，该变量由启动 Jobfill 的使用者管理。

```powershell
& .\scripts\use-jobfill.ps1 Restore
node src/cli.js switch --config $configFile --from-root $newRoot --to-root $oldRoot
node src/cli.js switch --config $configFile --from-root $newRoot --to-root $oldRoot --apply
node src/cli.js doctor --config $configFile
```

重新启动相关客户端，让其从旧入口建立会话。等独立助手的当前操作结束后，运行 `node src/cli.js stop` 停止本状态目录对应的中继。随后可在 Chrome 扩展管理页停用独立扩展。原配置、原扩展、个人资料和浏览器登录状态均无需复制到新项目。

## 在临时环境验证

```powershell
node --test tests/launcher.test.mjs tests/relay.test.mjs
```

测试创建临时 TOML、旧入口、状态目录和随机端口，验证 MCP 冷启动握手、配对码输出、已认证停止、Jobfill 的环境切换与恢复，以及 TOML 回滚后的逐字节一致性。用户真实账号、扩展安装、页面授权和当前 Codex 配置属于实际切换时的人工验证项。
