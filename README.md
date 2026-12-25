<div align="center">

# opencode-rail

**OpenCode Desktop右侧的对话导轨，帮助在长对话中快速找回之前的提问。**

每条用户提问对应右缘的一枚刻度，支持悬停预览、面板内搜索和点击跳回原文。

[![npm version](https://img.shields.io/npm/v/opencode-rail.svg?label=npm)](https://www.npmjs.com/package/opencode-rail) [![license: MIT](https://img.shields.io/badge/license-MIT-green)](./LICENSE) ![OpenCode Desktop 2.6+](https://img.shields.io/badge/OpenCode%20Desktop-2.6%2B-informational)

简体中文 | [English](#english)

</div>

opencode-rail在聊天窗口右侧提供一列用户提问刻度，将每条提问组织为可翻页的11格窗口。支持悬停预览、多关键词筛选和点击跳转定位原文，界面与词条支持中英文，并自动跟随当前主题配色。

## 功能特性

- **11格分页窗口**：右缘显示11枚刻度，蓝色刻度指示当前阅读位置对应的用户提问。蓝刻度顶到窗口边缘时，短暂停顿约140ms后翻半页回到窗口中部；打开面板时定位到当前窗口第一行。
- **统一的悬停高亮**：鼠标指向的高度对应的列表行与刻度同步高亮；面板可独立滚动，浏览已加载的全部用户提问。
- **面板内搜索**：支持多关键词AND筛选（不区分大小写），`↑`/`↓`选择结果，`Enter`跳转，`Esc`先清空搜索词、再次按下关闭面板。兼容中文输入法组词过程。输入框有内容或刚获得焦点时显示清除按钮`×`，点击后清空搜索词并取消输入焦点。
- **表头日期**：按本机时区显示月日。默认对应当前阅读行；开启“日期跟随悬停行”后对应鼠标悬停行（约180ms防抖：跨行过渡时保持上一个稳定悬停日期，不会回闪到阅读行；鼠标离开列表后恢复显示阅读行日期）。
- **悬停全文卡片**（默认关闭）：鼠标在列表行停留约500ms后，在面板左下角外侧显示该条提问的完整文本，卡片限高260px并支持内部滚动。
- **状态提示**：区分加载中、会话无用户提问、无搜索结果和加载失败四种状态，加载失败时点击提示可直接重试。
- **多语言界面**：自动跟随OpenCode界面语言，覆盖桌面端支持的64种界面语言（含繁体中文、日、韩、法、德、西、葡、俄、阿等），切换语言后界面文字与本地化日期即时更新，消息内容按自身文字方向排版。
- **交互细节**：面板高度仅随消息总数变化，搜索时尺寸不变；点击与拖动按位移阈值区分以防误触；非刻度行区域不响应点击与滚轮；过渡动画遵循系统“减弱动态效果”设置。

## 安装

需要OpenCode Desktop 2.6或更新版本。

### 通过npm安装（推荐）

使用OpenCode自带的命令安装（自动下载包并写入全局配置）：

```bash
opencode plugin add opencode-rail
```

也可以手动编辑全局配置文件（macOS/Linux为`~/.config/opencode/opencode.jsonc`，Windows为`%USERPROFILE%\.config\opencode\opencode.jsonc`），在`plugins`数组中添加一项：

```jsonc
{
  "plugins": ["opencode-rail"]
}
```

### 从GitHub源码安装

代码无需构建，克隆后由OpenCode直接加载源码目录：

```bash
git clone https://github.com/Neekolor/opencode-rail.git
```

将克隆目录的绝对路径加入全局`opencode.jsonc`的`plugins`数组：

```jsonc
{
  "plugins": [
    { "package": "<仓库目录的绝对路径>", "options": {} }
  ]
}
```

### 生效、更新与卸载

- **首次安装或升级后**：重启OpenCode Desktop使新版本生效（若后台服务缓存了旧包入口，可先执行`opencode service restart`再启动桌面端）。
- **代码调试**：在“设置→扩展→插件”中点击Reload进行热重载，无需重启软件。
- **卸载**：从`plugins`数组中移除对应条目，重启OpenCode Desktop。

## 使用说明

| 操作 | 效果 |
| --- | --- |
| 鼠标悬停在刻度列上约220ms（含上方表头与下方留白区域） | 展开面板并定位到当前窗口第一行 |
| 鼠标移出面板与刻度列 | 收起面板（输入框聚焦时保持打开以保护输入法输入；命令打开的固定面板需再次执行命令或按`Esc`关闭） |
| 在刻度上滚动滚轮 | 展开面板并滚动列表，会话正文位置不变 |
| 点击刻度或列表行 | 跳转到对应提问并短暂高亮原文 |
| 输入文字 | 按关键词即时筛选 |
| `↑` / `↓` | 切换选中的筛选结果 |
| `Enter` | 跳转到当前选中的提问 |
| `Esc` | 有搜索词时先清空，无搜索词时关闭面板 |
| 在命令面板执行“打开 / 关闭对话导轨”（英文界面为Toggle conversation rail） | 打开或关闭面板，打开时自动聚焦搜索框。默认无快捷键绑定，可在OpenCode快捷键设置中自行绑定 |

## 功能开关

点击表头右侧按钮切换到开关列表。以下四项默认关闭，修改后自动保存，重启软件后保留，并在多个已打开的窗口间同步。

| 开关 | 作用 |
| --- | --- |
| 日期跟随悬停行 | 表头日期跟随鼠标悬停行变化，关闭时固定对应当前阅读行 |
| 关闭面板时保留搜索词 | 重开面板时保留上次的搜索词；切换会话时始终清空 |
| 悬停行显示全文 | 在列表行悬停约500ms后显示该条提问的完整文本卡片 |
| 行文本深色 | 将列表行文字颜色加深一档，更接近正文浓度 |

## 隐私说明

插件仅通过OpenCode自身的只读接口读取当前会话的用户提问，不向第三方服务传输数据，也不需要执行命令、修改工作区文件或访问外部网络等系统权限。开关状态由OpenCode自动保存，插件不额外在本地创建文件。日志仅输出版本标记、消息数量和请求状态码，不包含消息正文。

## 已知限制

- 列表原生滚动条无法隐藏，翻页无滑动动画（受当前OpenCode界面接口限制）。
- 当会话滚至底部且最后一条提问较短时，高亮可能停留在倒数第二条提问上（与OpenCode的消息定位方式有关）。
- 单会话用户提问超过5000条时，全量加载仅保留最新的5000条，更早部分以当前会话已加载的内容为准。

## 开发与调试

```bash
npm install
npm run build   # 语法检查
npm run verify  # 词条与版本一致性等静态检查
npm run sim     # 本地模拟宿主测试（多组交互与异常场景）
npm pack --dry-run  # 预览npm发布包含的文件列表
```

```text
index.ts              服务端入口（注册插件id：opencode-rail）
gui/plugin.toml       界面插件清单
gui/init.js           界面逻辑
gui/locales/          中英文词条
scripts/verify.mjs    静态检查脚本
scripts/host-sim.mjs  模拟宿主测试脚本
CHANGELOG.md          版本更新记录（面向用户）
```

排查问题：在“设置→扩展→插件”详情页可查看插件日志，开头的`BUILD`时间用于确认当前加载的版本。

## 开源协议

[MIT](./LICENSE)

---

## English

**opencode-rail** adds a prompt rail to the right edge of OpenCode Desktop, making it easy to find and return to earlier prompts in long conversations.

Each user prompt maps to a tick: hover to preview and search, click to jump back to the original message.

### Features

- **11-tick paging window**: shows 11 ticks at a time, with a blue tick marking the prompt for your current reading position. When the active tick reaches an edge of the window, it pages by half a window after a ~140ms pause. Opening the panel lands on the first row of the current window.
- **Consistent hover highlight**: the row and tick at your pointer height highlight together. The panel scrolls independently.
- **Search**: multi-keyword AND filtering (case-insensitive). `↑`/`↓` to select, `Enter` to jump, `Esc` to clear and then close. IME composition friendly. A clear `×` button shows when typing or when the field gains focus; clicking it clears the query and blurs the field.
- **Header date**: local-time month and day. Follows the active row by default; with “Header date follows hovered row” enabled it follows the hovered row with a 180ms debounce (holding the last stable hovered date across row boundaries and returning to the active row when the pointer leaves the list).
- **Full-text card on hover** (off by default): holding the mouse on a row for 500ms opens a scrollable card with the full prompt outside the panel's bottom-left corner (max height 260px).
- **Status messages**: separate states for loading, empty session, no search matches, and load failure (click to retry).
- **Interface localization (64 languages)**: follows OpenCode's interface language across all 64 Desktop locales (including Traditional Chinese, Japanese, Korean, French, German, Spanish, Portuguese, Russian and Arabic), updating labels, localized month-day dates and the command palette title immediately on switch, with automatic text direction for prompts.

### Installation

Requires OpenCode Desktop 2.6 or later.

Install with OpenCode's CLI (downloads the package and updates global config):

```bash
opencode plugin add opencode-rail
```

Or edit the global config file (`~/.config/opencode/opencode.jsonc` on macOS/Linux, `%USERPROFILE%\.config\opencode\opencode.jsonc` on Windows) and add an entry to `plugins`:

```jsonc
{
  "plugins": ["opencode-rail"]
}
```

To install from source (no build step required), clone the repository and add the folder's absolute path to `plugins`:

```bash
git clone https://github.com/Neekolor/opencode-rail.git
```

```jsonc
{
  "plugins": [{ "package": "<absolute path to cloned folder>", "options": {} }]
}
```

Restart OpenCode Desktop after first install or version updates (run `opencode service restart` first if the background service cached an old package entry). During development, click **Reload** under Settings → Extensions → Plugins. To uninstall, remove the entry from `plugins` and restart.

### Usage

| Action | Result |
| --- | --- |
| Hover the tick column for ~220ms (header band and bottom padding included) | Open the panel at the first row of the current window |
| Move the pointer off the panel and ticks | Close the panel (stays open while the search field is focused; panels pinned via command require a command toggle or `Esc`) |
| Scroll the mouse wheel on ticks | Open the panel and scroll its list without moving the conversation |
| Click a tick or row | Jump to that prompt and briefly highlight it |
| Type / `↑` `↓` / `Enter` / `Esc` | Filter / move selection / jump to selection / clear search then close |
| Run “Toggle conversation rail” from the command palette | Open or close the panel, focusing search on open. No default shortcut; bind one in OpenCode's keybind settings if desired |

### Options

Click the rightmost button in the panel header to switch to the options list. All four default to **off** and persist across restarts and open windows.

| Option | What it does |
| --- | --- |
| Header date follows hovered row | Show the hovered row's date in the header instead of the active row's |
| Keep search text when panel closes | Keep the search text when reopening the panel; switching sessions still clears it |
| Show full text on row hover | Show the full prompt card after hovering a row for 500ms |
| Darker row text | Use a darker text color for row labels, closer to body text |

### Privacy

The plugin reads user prompts from your current session only through OpenCode's built-in read-only API and never sends data to third parties. It requires no system capabilities such as shell commands, workspace file edits, or external network access. OpenCode saves option settings automatically, and the plugin writes no extra local files. Logs print only a version tag, message counts, and HTTP status codes, never message content.

### Known limitations

- Native list scrollbars cannot be hidden and paging has no slide animation (current OpenCode API limits).
- At the bottom of a conversation with a short last prompt, the highlight may stay on the second-to-last prompt due to OpenCode's message anchoring.
- Sessions with over 5,000 user prompts keep the newest 5,000 on a full load; older prompts follow what is already loaded in the conversation view.

### Development

```bash
npm install
npm run build   # syntax check
npm run verify  # locale and version checks
npm run sim     # simulated-host tests (interactive and edge-case scenarios)
```

Run `npm pack --dry-run` to preview the files included in the npm package.

License: [MIT](./LICENSE).
