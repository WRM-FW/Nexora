# Nexora

<p align="center">
  <img src="https://img.shields.io/badge/Chromium-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white" alt="Chromium Manifest V3">
  <img src="https://img.shields.io/badge/JavaScript-Native-F7DF1E?logo=javascript&logoColor=222" alt="JavaScript">
  <img src="https://img.shields.io/badge/Media-HLS%20Support-0A7EA4" alt="HLS">
  <img src="https://img.shields.io/badge/License-MIT-green" alt="MIT">
</p>

Chromium Manifest V3 浏览器扩展：网页翻译、媒体嗅探下载、视频倍速与帧截图、网页元素隐藏。面向 Chrome / Edge，原生 JavaScript、无构建步骤，全部功能常开（没有功能开关）。

## 功能

- 网页翻译：覆盖式翻译，译文顶替原文显示，原文完整保留、一键精确还原。引擎二选一——Google 免费翻译（无 Key，默认）或自配的 AI 供应商链（按顺序故障顶替，单家请求超时自动切下一家；每家可单独测试连接）。逐单元判断翻译方向（外文→目标语言 / 目标语言→外文），简繁之间本地转换、不调模型；可屏蔽谩骂内容（仅 AI 引擎）；支持不翻译名单；翻译默认不开——点「翻译此页」或按 Alt+T 只翻当前这一次打开的页面，另有「本站始终翻译」开关，开了的站每次打开才自动翻译（新内容自动跟翻，X 的截断长帖先自动展开再翻）；可穿透开放的 Shadow DOM；新闻卡片、评论区、榜单等组件化结构按标题 / 正文分别收集，不整块漏译；翻译等待时原文末尾有加载提示，译文带「译」标识；快捷键修饰键（Alt / Ctrl / Shift）与按键可自定义；输入框可右键翻译。注：Alt+T / Alt+N 是浏览器命令绑定，可在 `chrome://extensions/shortcuts` 里改；设置页里的自定义键是页面内触发，两者互相独立。
- 媒体嗅探与下载：捕获当前页的视频 / 音频 / 流媒体资源（名称、大小、时长、分辨率、封面），在面板的「视频嗅探」区直接筛选、预览、复制链接、定位到页面、单个或批量下载；HLS（m3u8）自动合并为单个 MP4，多档清晰度可选、带进度与取消；也可「点选视频」——在网页上框选任意视频，原地弹出精简下载卡片。更完整的列表、视频控制（播放进度、倍速、音量、画中画、全屏、截图）在与来源标签页绑定的独立「媒体页」里。不处理 DRM 等受保护内容。
- 视频倍速：A 减速、D 加速、S 在 1.0 与上次速度间切换（每步 0.1），键位可在设置页修改。
- 视频帧截图：只给有实际内容的播放器注入截图按钮——氛围背景、直播流、隐藏或小尺寸视频不挂；按视频原始分辨率（`videoWidth` × `videoHeight`）存 PNG，受跨域 / DRM 限制时明确报错。
- 元素隐藏：点选隐藏网页元素，规则按域名保存在本机；设置页可启用通用预设，并查看、清空全部规则。可在设置里打开「页面悬浮按钮」，把翻译与点选隐藏缩成页面边缘的一个小 dock 常驻（可拖动、松手自动吸附左右、位置记住，随时可关）。

面板是工具栏弹窗（三段折叠：翻译 / 视频嗅探 / 页面净化）：点工具栏图标或按 Alt+N 打开，点页面任意处自动收起。面板不常驻，**HLS 合并与批量下载期间请保持面板打开**（合并跑在弹窗上下文里，关掉即中断）；需要一边看页面一边操作时，用「媒体页」或设置里的「页面悬浮按钮」。

## 开发与加载

要求：Chrome 或 Edge（支持 Manifest V3）；Node.js 仅用于运行测试，扩展本身零依赖、无构建。

```bash
npm install   # 只装测试用的 jsdom（devDependency），扩展运行不需要
npm test
```

本地加载：

1. 打开 `chrome://extensions/`（Edge 为 `edge://extensions/`）。
2. 开启「开发者模式」。
3. 点击「加载已解压的扩展程序」，选择本仓库根目录。
4. （可选）在扩展的「选项」页配置 AI 供应商与 API Key；不配也能用 Google 免费引擎翻译。

## 技术介绍

- Manifest V3；`background` 为 `type: module` 的 Service Worker，负责消息路由、设置存取、媒体捕获（`webRequest`）与右键菜单。
- Content Script 入口为无静态 `import` 的单文件，通过 `chrome.runtime.getURL()` + 动态 `import()` 加载扩展内模块，模块路径声明在 `web_accessible_resources` 中。
- 翻译收集分块、叶子、链接三条通道并做语言门拆解：容器混着界面语言时拆到内部单元各自判定，避免整段正文被界面字拖累跳过；渲染用克隆顶替并隐藏原文，布局中始终只有一个元素，不挤动宿主的 flex / grid 排版，克隆保留 `slot` 等属性；关闭翻译时按原 inline 样式字节级恢复 DOM。
- 全部翻译请求带超时（AI 20 秒 / Google 15 秒）与看门狗复位，单个供应商挂死不会堵住整页翻译。
- 权限：`storage`、`activeTab`、`contextMenus`、`webRequest`、`downloads`，加 `http://*/*`、`https://*/*` 站点权限（内容脚本注入与网络层媒体捕获需要）。
- 设置保存在本机 `chrome.storage.local`；API Key 只存本机，不经过任何服务器中转。
- 国际化：`_locales/zh_CN` 与 `_locales/en`（扩展名与描述）。
- 模块隔离：每项功能独立目录，初始化与消息处理均包裹 `try/catch`，单个模块异常不影响其他功能。

## 参考项目与许可证

- 翻译引擎的架构（块级单元、`[[L]]` 令牌、`@@` 批量协议、骨架缓存）与批量提示词改编自 Flip for X（MIT），详见 [docs/LICENSE_AUDIT.md](docs/LICENSE_AUDIT.md)。
- HLS 合并使用 vendored 的 mux.js 7.0.3（Apache-2.0），许可证文本在 `src/vendor/MUX-LICENSE.txt`。
- Immersive Translate、Cat Catch（猫抓）仅作功能形态研究，未复用代码（猫抓为 GPL-3.0）。

本项目许可证：MIT，见 [LICENSE](LICENSE)。
