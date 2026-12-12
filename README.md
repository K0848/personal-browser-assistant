<h1 align="center"><img src="docs/demo/header.svg" width="100%" alt="Personal Browser Assistant"></h1>

<p align="center"><strong>让 AI 在你的 Chrome 里查资料、填表单。登录和授权由你确认。</strong></p>

<p align="center">
  <a href="#开始使用">开始使用</a>　·　<a href="docs/guide.md">使用指南</a>　·　<a href="docs/compatibility.md">工具与兼容性</a>
</p>

> 查一下广州飞上海的航班，上午到虹桥，托运 20 公斤行李。含税多少钱？先别下单。

![携程查票实录。PBS 筛选航班并核对行李额，用户通过微信登录后，助手回到原页面核对含税总价。](docs/demo/preview.gif)

[▶ 观看 31 秒高清实录](https://raw.githubusercontent.com/K0848/personal-browser-assistant/main/docs/demo/pbs-ctrip.mp4)　这次查到的票价是 350 元。微信登录后，助手核对了含税总价 **550 元**，未下单。

## 开始使用

准备 **Chrome 135+** 和 **Node.js 22+**，无需安装 npm 依赖。

1. **启动服务**　[下载项目](https://github.com/K0848/personal-browser-assistant/archive/refs/heads/main.zip)并解压，在项目根目录运行 `node src/cli.js start`。
2. **加载扩展**　打开 `chrome://extensions`，开启开发者模式，点“加载已解压的扩展程序”，选择 `extension` 文件夹。
3. **接入助手**　[复制 Codex 配置](docs/guide.md#接入-codex)，改好路径并重启 Codex。Windows 默认自动连接，其他系统可[手动配对](docs/guide.md#连接排查)。

## 第一次填写

打开机票搜索页，把这句话发给助手。

> 用 PBS 把出发地填成广州，目的地填成上海。填完核对页面上的两个城市，先别点搜索。

打开 PBS，点网页标题就能回到原标签页检查。多个对话可并行操作不同网页，用颜色和会话编号区分。

## 需要你协助时

- **遇到登录**　有快捷登录时，PBS 会优先提示。你可以在网站上确认账号，也可以在右下角回复“改用微信登录”。
- **等待超时**　助手最多等 40 秒，超时后保留原标签页。处理完回到原对话说“继续”，助手会先核对当前页面。

## 连接与本机数据

**已就绪**表示扩展已连通本机服务，**已连接**表示助手也已接入。[连接排查](docs/guide.md#连接排查)

配对凭据和站点笔记保存在用户主目录的 `.pbs-independent`。助手可能收到网页内容和截图，只连接你信任的客户端。密码和验证码请直接在原网站输入。

---

项目早期版本基于 [huashu-chrome](https://github.com/alchaincyf/huashu-chrome) 1.2.0。原作者署名与 MIT 许可见 [LICENSE.browser-upstream](LICENSE.browser-upstream)。
