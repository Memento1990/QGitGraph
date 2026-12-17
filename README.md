# QGitGraph

QGitGraph 是面向 Windows 的 Git 提交图客户端。目标是在独立桌面窗口中复现 [Git Graph](https://marketplace.visualstudio.com/items?itemName=mhutchie.git-graph) 的公开操作行为，不依赖 VS Code，不打包原插件的实现或资源。

## 使用提交图

- 打开仓库，在历史范围中选择全部分支、当前 HEAD 或指定引用。按作者、提交说明、哈希、日期和引用查找提交。
- 单击提交查看详情，新配置默认在提交行内展开，也可切换到底部或右侧；按住 Ctrl 或 Cmd 单击另一条提交，比较两端的文件。合并提交可切换父提交。右键提交或引用可查看与该对象有关的操作。
- 在图中选择工作区节点查看未提交变更。同一路径可以同时出现在已暂存和未暂存组；两组分别比较 HEAD 与索引、索引与工作区。
- 打开历史文件查看统一或双栏 Diff。开始审阅后，仅在内容成功加载或文件成功打开后自动标为已阅。

| 操作 | 默认快捷键 |
| --- | --- |
| 打开仓库 | Ctrl+O |
| 查找提交 | Ctrl+F |
| 刷新 | Ctrl+R 或 F5 |
| 定位 HEAD | Ctrl+H |
| 循环定位储藏 | Ctrl+S |
| 跳到父／子提交 | Ctrl+↓／↑，按住 Shift 走替代路径 |
| 复制聚焦列表的选中提交 ID | Ctrl+C |

可在设置中调整查找、刷新、定位 HEAD 和储藏的快捷键。仓库默认只读；写操作、网络 Git 和外部工具要求明确授权。查看历史不会自动 fetch。

## 环境和开发

需要 Windows x64、Git for Windows 2.38+ 和正常注册的 Microsoft WebView2 Evergreen Runtime。开发需要 Node.js 22、Rust MSVC、Visual C++ Build Tools 和 Windows SDK。正式入口使用 Vue 3、Reka UI、shadcn-vue、Tauri 2 和 Rust。

安装锁定依赖后使用 `npm run desktop` 启动开发版本。自动测试只在断网 Windows Sandbox 中执行。仓库、工作树、临时配置和测试中间文件只写入来宾 `C:/QG/`，不在宿主建仓。宿主 `artifacts/` 只接收[白名单](scripts/lib/sandbox.mjs)内的必要测试报告和哈希绑定的日志，不接收 Git 夹具；`release/` 仅用于交付版本。两者均由 Git 忽略，按[本地产物清理规则](AGENTS.md#本地产物清理)保留和清理，不自动删除。

在项目根目录运行 `node scripts/test-sandbox.mjs` 做完整回归，或加 `--scripts-only` 只跑脚本与许可测试。入口使用本机忽略的 `artifacts/sandbox/tools.json`：按组列出相对于 `artifacts/` 的离线工具目录 `directory` 及文件名到 SHA-256 的映射 `files`。目录只读映射，缺少输入或已有沙箱时停止。每轮只从来宾回收 `artifacts/sandbox/<运行 ID>/output/` 中的报告，宿主将其哈希写入同级 `receipts.json`。

- [功能对照](docs/parity-matrix.md) · [公开行为规格](docs/parity-spec-0.2.md) · [独立实现边界](docs/implementation-boundary.md)
- [安全模型](SECURITY.md) · [自有代码许可](LICENSE) · [第三方许可和源码](THIRD_PARTY_NOTICES.md)
