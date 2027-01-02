# 更新日志 / Changelog

## 0.4.1

构建标记：`BUILD 2027-01-02 20:23`

- 改进测试中对激活刻度的识别方式，避免刻度宽度样式调整时测试断言失真。

**English**

- Improved how tests identify the active tick, so a tick width style change no longer silently breaks the assertion.

## 0.4.0

构建标记：`BUILD 2026-12-31 22:33`

- 修复阅读位置落在已加载消息窗口之外时，右缘高亮与列表选中项可能被改到更早一条提问上的问题。
- 修复带搜索词关闭面板后定位状态残留、后续阅读到窗口边缘时跳过短暂停顿直接翻页的问题；同时补齐宿主自行关闭面板时的定位状态清理。
- 修复通过命令固定面板后，鼠标移出面板时悬停高亮和悬停全文卡片没有立即消去的问题。
- 减少新消息尚未进入服务端分页结果期间，随时间线事件频繁重复请求消息列表的情况。

**English**

- Fixed an issue where the right-edge highlight and the selected list row could be moved to an earlier prompt when the reading position fell outside the loaded message window.
- Fixed leftover positioning state after closing the panel with a search term, which could cause edge paging to skip the brief pause when reading reached the window edge; also completed positioning state cleanup when the host closes the panel on its own.
- Fixed an issue where the hover highlight and hover full-text card did not clear immediately when the pointer left a panel pinned open via the command.
- Reduced repeated message-list requests triggered by timeline events while new messages have not yet appeared in the server's paginated results.

## 0.3.0

构建标记：`BUILD 2026-12-25 15:05`

- 界面语言自动跟随OpenCode桌面端语言设置，覆盖桌面端支持的64种界面语言（含繁体中文、日、韩、法、德、西、葡、俄、阿等语言）。
- 切换界面语言后，面板内搜索提示、按钮提示、状态提示、设置开关名称与命令面板中的开关命令名称都会立即切换为新语言，无需重启或重开插件。
- 表头月日日期改用桌面端当前语言的本地化日期格式显示（包括当地月份写法与数字习惯）。
- 列表消息和悬停全文卡片按文本自身方向排版，界面语言与提问语言不一致（如中文界面查看阿拉伯语提问）时也能正确阅读，同时适配从右向左语言的界面镜像布局。

**English**

- The interface language now follows the OpenCode Desktop language setting, covering all 64 interface languages supported by the desktop app (including Traditional Chinese, Japanese, Korean, French, German, Spanish, Portuguese, Russian, Arabic, and more).
- After switching the interface language, the search placeholder, button tooltips, status messages, setting names, and the toggle command name in the command palette all switch to the new language immediately, without restarting or reopening the plugin.
- The month-and-day date in the header now uses the desktop app's localized date format for the current language, including local month names and number conventions.
- List messages and the hover full-text card now follow each text's own writing direction, so prompts remain readable when the interface language differs from the prompt language (for example, viewing an Arabic prompt with a Chinese interface); the layout also mirrors correctly for right-to-left interface languages.

## 0.2.2

构建标记：`BUILD 2026-12-24 23:02`

- 调整设置页底部版权行的位置与留白，并优化悬停全文卡的行距。
- 修复进入设置页再返回消息后，列表跳回第一页的问题；返回后会回到当前阅读位置所在的页面。
- 修复拉取消息失败后可能长时间停留在旧数据或一直显示加载中的问题；失败后会按间隔自动恢复，仍可点击提示立即重试。
- 修复点击跳转后若宿主长时间未返回有效阅读位置，高亮状态可能一直停留在点击项上的问题。
- 修复服务端异常分页返回重叠或重复消息时，列表出现重复条目与重复编号的问题。
- 修复会话回退等边界下可能显示当前可见范围之后提问的问题，同时避免接口数据尚未跟上时把长列表过度截短。
- 优化长会话下的搜索筛选与列表刷新开销，减少重复文本处理与未变化行的版本计算。

**English**

- Adjusted the position and spacing of the copyright footer in settings, and improved the line height of the hover full-text card.
- Fixed the message list jumping back to the first page after entering settings and returning; it now returns to the page containing the current reading position.
- Fixed an issue where a failed fetch could leave the panel on stale data or stuck on loading for a long time; it now recovers automatically at intervals and still allows clicking the message to retry immediately.
- Fixed an issue where the highlight could stay stuck on the clicked item if the host did not return a valid reading position for a long time after a click-to-jump.
- Fixed duplicate entries and duplicate numbering in the list when the server returned overlapping or duplicated pages.
- Fixed cases where prompts beyond the currently visible range could appear after a session rollback or similar boundaries, while avoiding over-trimming long lists while API data has not caught up.
- Improved search filtering and list refresh overhead in long sessions by reducing repeated text processing and version computation for unchanged rows.
