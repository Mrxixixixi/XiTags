# XiTags for Zotero

**条目列表中的彩色标签芯片，点击即可编辑。**

[English](README.md) | **简体中文**

一个适用于 **Zotero 7 – 10** 的插件：在条目列表中新增 **Tags（标签）** 列，将条目的标签显示为彩色芯片。点击单元格即可打开模态编辑窗口，无需离开列表就能添加、移除标签和设置标签颜色。

![Zotero 7+](https://img.shields.io/badge/Zotero-7%20%7C%208%20%7C%209%20%7C%2010-CC2936) ![License](https://img.shields.io/badge/License-AGPL--3.0--or--later-blue)

## 功能特性

### 标签列

![条目列表中的 XiTags 列](docs/column.svg)

每个条目的标签都会显示在新增的 **Tags** 列中，每个标签对应一个芯片。

- **有色芯片** — 带有 Zotero 标签色的标签以该颜色作为背景。文字颜色按对比度自动选择，与 Zotero 标签选择器使用同一规则，芯片始终清晰可读。
- **无色芯片** — 没有颜色的标签显示为中性描边芯片，在普通行和选中行上都清晰可见。
- **`+N` 折叠显示** — 标签较多的行只显示前 `maxChips` 个标签，其余折叠为 `+N` 芯片。完整列表始终可通过悬停提示和无障碍标签获取。
- **点击编辑** — 点击任意 Tags 单元格（包括空单元格）即可打开该条目的标签编辑窗口。点击不会改变行的选中状态，不会丢失当前浏览位置。
- **尊重列选择器设置** — 插件首次启动时会自动显示该列。之后若手动隐藏，它会保持隐藏。

### 标签编辑窗口

![XiTags 标签编辑窗口](docs/dialog.svg)

针对被点击条目弹出的模态窗口，顶部显示该条目的图标、标题和类型。

- **移除标签（✕）** — 从该条目上移除标签。
- **添加标签** — 输入新标签后按 **Enter** 或点击 **Add**。**Available tags** 列出文库中已有的手动标签，并随输入实时筛选。已在条目上的标签显示为灰色并带 ✓，方向键会跳过它们。
- **设置或清除标签颜色** — 点击标签旁的圆形色块，打开 Zotero 内置的九色调色板（以及 **No color**）。颜色是**文库级**的，与 Zotero 标签选择器完全一致：同一标签在整个文库中同步变色。
- **标记自动标签** — 从元数据导入的标签会显示 `automatic` 徽标，便于与手动添加的标签区分。建议列表只提供手动标签。
- **即时保存** — 没有保存按钮。每项修改立即写入，关闭窗口不会弹出提示。
- **Zotero 10 上可撤销** — 标签修改会进入 Zotero 的撤销栈，**Edit → Undo** 即可撤销。

![XiTags 调色板](docs/palette.svg)

### 键盘操作

| 按键 | 操作 |
|---|---|
| **Enter**（在输入框中） | 添加输入的标签或高亮的建议 |
| **↑ / ↓**（在输入框中） | 在建议列表中移动高亮 |
| **Esc** | 先关闭调色板，否则关闭编辑窗口 |

## 安装

1. 从 [Releases 页面](https://github.com/Mrxixixixi/XiTags/releases/latest)下载 `xitags.xpi`。
2. 在 Zotero 中：**Tools → Plugins → 齿轮图标 → Install Plugin From File…**，选择 `xitags.xpi`。
3. 如有提示请重启 Zotero。**Tags** 列将出现在条目列表中。如未看到，右键点击列标题并勾选 **Tags**。

## 自动更新

插件会自动检查更新。每个新版本都以 GitHub Release 形式发布，Zotero 会像对待其他插件一样提示更新，无需手动重新安装。

也可以手动检查：**Tools → Plugins → 齿轮图标 → Check for Updates**。

## 兼容性

XiTags 支持 **Zotero 7 到 10**。Zotero 发布新大版本的速度较快；如果新大版本发布后 Zotero 提示插件不兼容，请等待下一版 XiTags 提供支持。

## 偏好设置

可在 Zotero 的 Config Editor（`about:config`）中修改，前缀均为 `extensions.zotero.xitags.`：

| 偏好 | 默认值 | 含义 |
|---|---|---|
| `autoShowColumn` | `true` | 插件首次启动时显示 Tags 列 |
| `maxChips` | `5` | 单元格折叠为 `+N` 之前显示的芯片数 |
| `columnWidth` | `220` | 列的初始宽度（像素） |
| `suggestExistingTags` | `true` | 在输入框下方显示 **Available tags** 列表 |

## 常见问题

**看不到 Tags 列。**
在条目列表中右键点击任意列标题，勾选 **Tags**。插件只会自动显示一次，之后完全尊重你在列选择器中的设置。

**Zotero 提示插件不兼容。**
你的 Zotero 版本高于 XiTags 当前支持的版本。请参阅[兼容性](#兼容性)。

**没有收到更新提示。**
Zotero 按自己的计划检查插件更新；可以通过 **Tools → Plugins → 齿轮图标 → Check for Updates** 手动触发。

## 许可证

AGPL-3.0-or-later，与 Zotero 插件惯例一致。
