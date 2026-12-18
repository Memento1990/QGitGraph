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

安装锁定依赖后使用 `npm run desktop` 启动开发版本。验证直接在本机 Windows 执行，不启动 Windows Sandbox。L1/L2 不建仓或安装；真实 Git 测试仅限 `artifacts/sandbox/<运行 ID>/work/` 下的合成夹具。每轮独立工作目录、临时目录、Git 配置和 profile。依赖离线、Git 限文件传输、驱动限回环，不等同于系统断网。只收取[白名单](scripts/lib/sandbox.mjs)证据，产物按[清理规则](AGENTS.md#本地产物清理)处理，不自动删除。

日常用 `npm run check:fast`，可追加 `-- tests/graph.test.ts` 限定前端用例；开发收尾用 `npm run check:dev` 做全套宿主安全检查。未知测试须审查后纳入，不允许随意扩大筛选。宿主验证不替代 [Release 验收](docs/refactor-acceptance.md)。验证流程如下：

| 级别 | 入口与范围 | 本机独立执行实例 |
|---|---|---|
| L1 快速验证 | `npm run check:fast`，日常增量检查 | 否 |
| L2 开发验收 | `npm run check:dev`，宿主安全全集 | 否 |
| L3 专项诊断 | `npm run check:diagnose -- logic` 先测脚本逻辑；再按需选择 `integration`（前端与 Rust 集成）、`desktop`、`ux`、`performance`、`installation` 或 `scripts` | 纯逻辑否，真实专项是 |
| L3 最终验收 | `npm run check:release`，明确准备发行或本轮收尾时使用 | 是，单轮最终 Release 全套 |

同类失败或受阻连续两次即锁定全量，先记录根因和修复，针对本次来源完成相关专项。脚本问题先在宿主纯逻辑测试中解决。专项只产生诊断证据，不替代最终验收；禁止拼接报告或绕过失败。最终验收失败不自动重跑。相同输入只读复用，变更须重新核验；每次输出独立。

入口使用本机忽略的 `artifacts/sandbox/tools.json`：按组列出相对于 `artifacts/` 的离线工具目录 `directory` 及文件名到 SHA-256 的映射 `files`。沿用历史目录名与失败记录，工具按哈希复核，缺少输入或执行冲突时停止。每轮只核验 `artifacts/sandbox/<运行 ID>/output/` 中的报告，宿主将其哈希写入同级 `receipts.json`。

- [功能对照](docs/parity-matrix.md) · [公开行为规格](docs/parity-spec-0.2.md) · [独立实现边界](docs/implementation-boundary.md)
- [安全模型](SECURITY.md) · [自有代码许可](LICENSE) · [第三方许可和源码](THIRD_PARTY_NOTICES.md)

### 专项诊断与解锁

本机安装须在初态干净、未提升的交互式 Windows 标准用户中进行。预检发现现用安装、注册、快捷方式或正式配置时，保持原状并停止。正常启动必须走正式入口和已注册的微软签名 Evergreen；不安装系统运行时、不改机器策略，受控驱动不能替代普通启动。

- 优先使用 `npm run check:diagnose -- logic` 检查测试脚本规则。真实环境问题再用 `npm run check:diagnose -- installation` 等单项命令。scripts 只跑脚本与许可，integration 只跑前端和原生集成检查，desktop 只做桌面场景，ux 另含两套主题和截图，performance 单独对比 A/B。仅 performance 和 final 构建两版，其他需要程序的专项只构建当前 B。
- 已确认根因并实施处理后，向对应专项追加 `--root-cause "具体原因" --fix "实际处理"`。两项同时填写，不含私有路径、凭据、代码或原始日志。仅匹配领域、完整签收、检验通过且来源一致的专项可解除连续失败限制。未解决、变更来源或换无关专项都不能代替。
- 宿主在准备全量输入前检查停跑记录及同源 L2。专项和最终都写独立的运行 ID，收据中的 inputId 指向重验过的只读输入；不重用旧程序、工作目录和报告。最终只承认 mode=release、scope=final、同轮哈希绑定的全套证据。脚本旧入口不带参数时直接拒绝；原 --scripts-only 限诊断。

## 性能基线与清理

首次 A 为验收表锁定的提交；已晋升后以最近一次验收通过的宿主源码输入为 A。禁止重用历史运行的程序。L3 最终验收通过仍需逐张检查本轮 40 张关键截图。工程、视觉结论均通过，才可用 `node scripts/retention.mjs --promote <运行ID> --receipt <receipts.json的SHA256> --visual-passed` 记录晋升；不得根据目录日期推断。未通过的运行不晋升。

使用 `npm run artifacts:preview` 输出逐文件预览，不自动删除。仅针对当前具体清单明确批准后，才可执行 `node scripts/retention.mjs --apply <清单指纹>`。已变动或不可核实的文件停止或跳过，清理后核对保留项和实际空间。历史材料、未登记的产物、完整发行物和备份保持不动。
