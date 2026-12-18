# QGitGraph 架构收敛验收检查表

在业务修改前冻结。按编号记录日期、运行 ID、实际值、证据文件名和 SHA-256、缺陷及复测。未填写均为未测；通过、失败、受阻、不适用（说明原因）分开。不得用旧版、未测或自动化冒充当前验收或用户反馈。变更判据须先确认并留痕。原始材料仅本地保存。

## 01 范围 Q1–22

S-01：一次性统一正式 Vue 工作台，不改布局、密度或产品定位。专业绘制及系统原生选择器例外。保留旧偏好，不恢复主动移除的更新、使用记录、暂存提交同步。歧义单列确认。S-02：不扩权、不提交推送发布、不覆盖用户安装或 profile，不在宿主建测试仓库或改 Git 配置。

## 02 改造前 A 身份

A-01：干净提交 aa65385cb62a708248e16b906e73c2e0c07d953f，tree 38a0b5736b66c35b2adf8346a979676706a178de。复测核对以下工作树字节 SHA-256，注意换行转换。禁止用修改后代码冒充 A。

- package.json：46c45e7a70dad18ac762f5219f81cc79b62db3ec20e2b11095e5869717880641
- package-lock.json：a94597fa2511cde009686c8dcbc8a177046d3ea79ee58e0f12123962143f1b06
- src-tauri/Cargo.toml：f66b9c2a0a60704f868f610d4d8be5fd216631d5d38a68bee1760049c1f60f69
- src-tauri/Cargo.lock：ab0fa7a40ae8c58c8813cd2c8c0396fcf2c4bd7e02f38f9da423d94f1683a78c
- src-tauri/tauri.conf.json：6a373c593dace5442420cd7cf24dfa307c39f4c5ac5bc1d22545dcdf6db63295
- vite.config.ts：6e9e33fdd3f7705d3c93ea106b01936f894b8378e9d23e087641355e74cb8a24

A-02：记录两版实际源清单、锁、工具链、依赖、Git、系统、WebView2/驱动、DPI、窗口、主题、样本与二进制指纹。不可复现标受阻。

## 03 控件位置与状态矩阵 Q5、6、9

以下是静态起点，逐视图补查动态控件与嵌套组合。每处宽屏深浅分别检查默认、悬停、按下、选中、禁用、焦点、加载、错误与中英文。按钮/图标、输入/多行、复选/单选/开关、选择/搜索、菜单、确认弹窗、提示浮层、页签/折叠、通知/错误、徽标、加载、分隔条均复用统一实现；专业面板内通用控件不豁免。验证反例：绕用原生控件、旧依赖、基础组件反向引用业务、主题硬编码均被拦截。

|ID|视图|候选标签|深/浅|证据|
|---|---|---|---|---|
| UI-01 | src/App.vue | button L411/411/411/411/411/411/411/411/418/418/418/418/419/419/420/421/422/422/422/422/422/428/428/432/432/435/435/446/449/449/449/449/449/449/449/449/449/450/450/450/451/452/453/455/455/455/455/455/455/456/456/456/456/456/457/458/459/460/461；RepositoryMenu L418；RepositoryOpenDialog L436；TrustDialog L437；SettingsDialog L438；HistoryQueryDialog L439；ActionDialog L441；MetadataDialog L442；DialogRoot L443/449/450/455/456；DialogOverlay L443/449/450/455/456；DialogContent L443/449/450/455/456；input L449 | 未测 | — |
| UI-02 | src/components/ActionDialog.vue | DialogRoot L31；DialogOverlay L33；DialogContent L34；button L43/106/108/109/110/111；input L58/74；label L62；textarea L64；select L69 | 未测 | — |
| UI-03 | src/components/AuthorAvatar.vue | 组合或专业渲染，需核查动态节点 | 未测 | — |
| UI-04 | src/components/BranchPicker.vue | DialogRoot L86；DialogOverlay L88；DialogContent L89；button L96/107/126/133/133；label L100/128；input L102/129 | 未测 | — |
| UI-05 | src/components/CommitInspector.vue | button L62/62/64/65/70/72；label L77/77/78；select L77/77；input L78 | 未测 | — |
| UI-06 | src/components/DiffPanel.vue | button L70/74/75/75/75/75/76/79/83/84/86/86/91；label L72/73；select L72/73 | 未测 | — |
| UI-07 | src/components/FileTree.vue | 组合或专业渲染，需核查动态节点 | 未测 | — |
| UI-08 | src/components/HistoryPanel.vue | label L253/255/256/262；select L253/254/256/263/266；input L255/262；button L257/258/271/271/272/284/306/319 | 未测 | — |
| UI-09 | src/components/HistoryQueryDialog.vue | DialogRoot L15；DialogOverlay L15；DialogContent L15；label L15/15/15/15/15/15/15/15/15/15/15/15/15；select L15/15/15/15；fieldset L15；input L15/15/15/15/15/15/15；textarea L15/15；details L15；summary L15；button L15 | 未测 | — |
| UI-10 | src/components/LocalChangesPanel.vue | button L52/59/63 | 未测 | — |
| UI-11 | src/components/MessageText.vue | 组合或专业渲染，需核查动态节点 | 未测 | — |
| UI-12 | src/components/MetadataDialog.vue | DialogRoot L27；DialogOverlay L27；DialogContent L27；button L30/30/30/30/33/33/33/33/33/35/35/35/35/36/37/38；label L36/36/36/37/37/37；input L36/36/37/37；select L36/37 | 未测 | — |
| UI-13 | src/components/RepositoryMenu.vue | DropdownMenu L63；DropdownMenuTrigger L64；button L66；DropdownMenuContent L71；DropdownMenuSeparator L80；DropdownMenuSubTrigger L82；DropdownMenuSubContent L85；DropdownMenuItem L86 | 未测 | — |
| UI-14 | src/components/RepositoryOpenDialog.vue | DialogRoot L17；DialogOverlay L17；DialogContent L17；label L21/22/23；select L21；input L22/23；button L22/25/25 | 未测 | — |
| UI-15 | src/components/RepositorySidebar.vue | button L135/163/179/182/198/200/216；label L137；input L139；TreeRoot L142；TreeItem L147；RepositoryMenu L170 | 未测 | — |
| UI-16 | src/components/SettingsDialog.vue | DialogRoot L160/238；DialogOverlay L162/239；DialogContent L163/240；button L166/178/179/189/216/229/230/231/233/254/254；label L169/186/249；select L170/193；input L192/197/249；textarea L196；fieldset L247 | 未测 | — |
| UI-17 | src/components/SizeHandle.vue | 组合或专业渲染，需核查动态节点 | 未测 | — |
| UI-18 | src/components/TrustDialog.vue | DialogRoot L25；DialogOverlay L25；DialogContent L25；button L28/28/30/30/30/31/32；label L31；input L31 | 未测 | — |

## 04 旧实现与回归迁移 Q7、8

OLD 行列出旧文件移除预览及替代位置（组件默认在 src/components/，其他前端路径相对于 src/）。预览不代表删除，也不代表已通过等价验收。逐项核对入口、依赖、类型、样式、测试和诊断脚本；填写迁移/替代/明确移除、等价场景与证据。迁移有效断言后再预览确认批量删除。Vue 唯一正式入口，不排除失败测试冒充通过。

|ID|原位置|状态|去向与证据|
|---|---|---|---|
| OLD-01 | src/ui/actions.ts | 已移除，L2 通过 | controllers/actions.ts、ActionDialog.vue；34391 B |
| OLD-02 | src/ui/app.ts | 已移除，L2 通过 | App.vue、controllers/workspace.ts；130894 B |
| OLD-03 | src/ui/branch-picker.ts | 已移除，L2 通过 | BranchPicker.vue；3430 B |
| OLD-04 | src/ui/details.css | 已移除，L2 通过 | CommitInspector.vue、controllers/history.ts；4043 B |
| OLD-05 | src/ui/details.ts | 已移除，L2 通过 | CommitInspector.vue、controllers/history.ts；62427 B |
| OLD-06 | src/ui/diff-view.css | 已移除，L2 通过 | DiffPanel.vue、controllers/diff.ts；5042 B |
| OLD-07 | src/ui/diff-view.ts | 已移除，L2 通过 | DiffPanel.vue、controllers/diff.ts；40256 B |
| OLD-08 | src/ui/dom.ts | 已移除，L2 通过 | components/ui/；19293 B |
| OLD-09 | src/ui/history-documents.css | 已移除，L2 通过 | controllers/history.ts、lib/diff.ts；4246 B |
| OLD-10 | src/ui/history-documents.ts | 已移除，L2 通过 | controllers/history.ts、lib/diff.ts；24456 B |
| OLD-11 | src/ui/icons.ts | 已移除，L2 通过 | lucide-vue-next；3557 B |
| OLD-12 | src/ui/local-changes.css | 已移除，L2 通过 | LocalChangesPanel.vue；6185 B |
| OLD-13 | src/ui/local-changes.ts | 已移除，L2 通过 | LocalChangesPanel.vue；36897 B |
| OLD-14 | src/ui/message.ts | 已移除，L2 通过 | MessageText.vue；1894 B |
| OLD-15 | src/ui/navigation.ts | 已移除，L2 通过 | lib/navigation.ts；4405 B |
| OLD-16 | src/ui/repository-toolbar.ts | 已移除，L2 通过 | App.vue、RepositoryMenu.vue；2830 B |
| OLD-17 | src/ui/repository-tree.css | 已移除，L2 通过 | RepositorySidebar.vue；7627 B |
| OLD-18 | src/ui/repository-tree.ts | 已移除，L2 通过 | RepositorySidebar.vue；37588 B |
| OLD-19 | src/ui/scope.ts | 已移除，L2 通过 | HistoryQueryDialog.vue；5150 B |
| OLD-20 | src/ui/settings.ts | 已移除，L2 通过 | SettingsDialog.vue；23204 B |
| OLD-21 | src/ui/statusbar.css | 已移除，L2 通过 | App.vue、lib/status.ts；6786 B |
| OLD-22 | src/ui/statusbar.ts | 已移除，L2 通过 | App.vue、lib/status.ts；26757 B |
| OLD-23 | src/ui/styles.css | 已移除，L2 通过 | styles/workbench.css；31532 B |
| OLD-24 | src/ui/table.ts | 已移除，L2 通过 | HistoryPanel.vue、lib/graph.ts；33893 B |
| OLD-25 | src/ui/workspace.css | 已移除，L2 通过 | styles/workbench.css；5194 B |
| REG-01 | tests/action-generation.test.ts | 已迁移，L2 通过 | vue-actions-controller |
| REG-02 | tests/app-directory.test.ts | 已迁移，L2 通过 | vue-workspace-controller、vue-app-integration |
| REG-03 | tests/app-i18n.test.ts | 已迁移，L2 通过 | vue-app-integration、vue-settings、i18n |
| REG-04 | tests/details-performance.test.ts | 已迁移，L2 通过 | history-render-models、vue-history-controller |
| REG-05 | tests/diff-navigation.test.ts | 已迁移，L2 通过 | history-render-models、vue-diff-controller |
| REG-06 | tests/frontend-app-performance.test.ts | 已迁移，L2 通过 | vue-app-integration、vue-workspace-controller |
| REG-07 | tests/history-i18n.test.ts | 已迁移，L2 通过 | vue-app-integration、vue-message、i18n |
| REG-08 | tests/i18n-dom.test.ts | 已迁移，L2 通过 | vue-settings、vue-app-integration |
| REG-09 | tests/i18n.test.ts | 已保留，L2 通过 | 原文件保留，不再依赖旧界面 |
| REG-10 | tests/local-changes-view.test.ts | 已迁移，L2 通过 | vue-local-changes-controller、vue-app-integration |
| REG-11 | tests/parity-settings-actions.test.ts | 已保留，L2 通过 | 原文件保留，改用控制器 |
| REG-12 | tests/repository-tree.test.ts | 已迁移，L2 通过 | vue-navigation、vue-workspace-controller |
| REG-13 | tests/status-view.test.ts | 已迁移，L2 通过 | status-model、vue-app-integration |
| REG-14 | tests/ui-parity-model.test.ts | 已保留，L2 通过 | 原文件保留，引用 lib/navigation |
| REG-15 | tests/vue-app-integration.test.ts | 已保留，L2 通过 | 原文件保留；旧入口哨兵改由架构检查负责 |

## 05 职责与所有权 Q10

- M-01：打开、替换失败、关闭重开，前端持有意图，Rust 验证成功后才交接监听。
- M-02：同 common dir 写互斥，独立读取可并行；前端呈现、原生调度和回收。
- M-03：伪造普通配置、撤销再授权，原生身份与代次最终裁决，旧请求失效。
- M-04：旧配置、保存失败、损坏及重启；视图归前端，原子写入、校验和权限分离归 Rust。
- M-05：慢快照时历史先行，补丁优先，单侧按需，有界缓存；各职责可独立测试。

## 06 异步 Q11

AS-01：延迟历史、详情、快照、Diff，A→B→A 后旧成功/错误/清理均不覆盖新任务。AS-02：排队前后、执行中、结束后取消；结果分类、忙碌释放与进程回收正确。AS-03：写后仅发布匹配代次快照，刷新完成再解锁；失败可恢复，不假设回滚。

## 07 IPC Q12–14

每项核对注册、调用名、实际 TS 请求进 Rust 反序列化和校验，Rust 响应由 TS 消费，覆盖空值、枚举和错误。新增命令、漏注册、改名或类型漂移反例必须失败。L2 纯数据，L3 实际 IPC。

|ID|A 注册命令|状态|双端证据|
|---|---|---|---|
| IPC-01 | diagnostics | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-02 | get_performance_data | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-03 | load_state | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-04 | save_state | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-05 | pick_repository | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-06 | open_repository | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-07 | probe_repository | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-08 | deactivate_repository | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-09 | trust_repository | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-10 | get_trust_state | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-11 | set_directory_trust | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-12 | set_repository_trust | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-13 | discover_repositories | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-14 | get_refs | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-15 | get_history | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-16 | get_working_state | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-17 | get_commit_detail | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-18 | compare_commits | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-19 | get_diff | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-20 | get_diff_patch | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-21 | get_file_content | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-22 | get_stashes | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-23 | get_remotes | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-24 | get_repo_config | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-25 | git_action | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-26 | cancel_request | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-27 | open_terminal | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-28 | open_editor | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-29 | external_diff | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-30 | open_url | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-31 | copy_text | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-32 | export_config | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-33 | import_config | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-34 | get_snapshot | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-35 | get_tag_detail | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-36 | get_stash_detail | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-37 | get_containment | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-38 | get_submodules | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-39 | verify_signature | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-40 | archive_ref | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |
| IPC-41 | open_snapshot | L2 通过；L3 未测 | src-tauri/tests/ipc/cases.ts、contract.rs |

- CT-01：快照正常、空、未知、冲突、过期、bare，未知不作干净。
- CT-02：历史分页、多父、引用、空与特殊字符，顺序和身份不变。
- CT-03：Diff 重命名、删除、二进制、截断、暂存和侧内容，路径基准正确。
- CT-04：合法参数、缺项、枚举非法、选项冲突、授权不足，无效输入不写。
- CT-05：错误码、结构、取消、过期及空成功分类，不吞失败。

## 08 三级验证 Q1–4

L1：受影响模块、类型和增量编译，不明时扩大到 L2 安全集。L2：宿主白名单纯逻辑、组件、架构约束、契约、类型、前端构建、Rust 编译/纯逻辑/格式/Clippy，未知测试不默认运行。独立开发配置仅只读。L3：直接在本机 Windows 全新运行实例执行，不启动 Windows Sandbox。每轮只在 artifacts/sandbox/<UUID>/work 内创建合成夹具和独立 tmp；核验输入与输出，禁用 Git 网络传输，不接触日常配置。

### L3 分流与强制检查（优先于此前运行记录）

| 编号 | 操作 | 必须观察到的结果 |
|---|---|---|
| LV-01 | L1、L2、专项 logic 与无效参数 | 均不启动真实执行实例；不合法参数失败，不能回退为全量 |
| LV-02 | 宿主先复现脚本问题，分测桌面、截图、性能、安装、集成、脚本 | 每次只运行指定领域和必要前置；真实专项独立本机实例，截图仅合成应用窗口 |
| LV-03 | 同一来源重复执行，替换任意输入字节 | 原始源码包、工具按内容身份只读复用；变更不错误命中；新输出目录、运行 ID、收据均独立 |
| LV-04 | 同类连续失败两次，穿插无关专项成功 | 在准备全量输入及启动前拒绝；不同阶段不能解除限制，记录根因与修复后须相应专项验证通过 |
| LV-05 | 以专项报告、旧收据、不同运行或不同程序混合申请发行及晋升 | 全部拒绝。专项即使通过也不计最终；失败、受阻、缺项、零样本均非通过 |
| LV-06 | 排查完成，针对最终源码通过 L2，再执行一次 L3 最终验收 | 全新本机实例同轮完整 Release、真实 Git、双主题、性能、安装和哈希检查，保留所有原门槛；无自动全量重试 |

当前已运行的旧流程仅回收并保留证据，不用作新流程的最终通过。真实 Git 写入只允许本轮受控夹具，不允许回退到日常 profile。依次执行：调整规则、脚本和自动测试、宿主验证、专项排查、最终单轮验收。

## 09 Release 验证

D-01：版本、许可、NSIS、源码、exe、安装器哈希一致，无测试 helper。D-02：实际 Vue 全量场景核对，缺项、重复、受助、筛选、失败、Debug 或指纹不符拒收，默认不走旧入口。

## 10 模拟体验 Q18、21

以下每项宽屏深浅各一次。真实 Release 点击、按键操作后记录界面与业务断言、工具、缺陷和截图 ID。网页预览不替代桌面；无图、图不可辨识或未实际看图不判视觉通过。

|ID|场景|操作|通过标准|深/浅|证据|
|---|---|---|---|---|---|
| UX-01 | 启动|空白配置启动|无旧数据、误授信或遮挡 | 未测 | — |
| UX-02 | 打开|选择本轮合成仓库，再试无效路径|进度和首屏可见，失败保留原上下文 | 未测 | — |
| UX-03 | 目录|折叠展开，A→B→A|选中与激活一致，迟到结果不覆盖 | 未测 | — |
| UX-04 | 四组|切仓展开目录、子模块、标签、储藏|同级，后三组跟仓库，无分支侧树 | 未测 | — |
| UX-05 | 分支|从仓库行打开快捷菜单再取消|焦点返回，不误写 | 未测 | — |
| UX-06 | 提交图|滚动分页，选择合并行与引用|泳道连续、行列对齐，无跳动 | 未测 | — |
| UX-07 | 查找|筛选、无结果、清空|正确恢复范围，错误区别于空结果 | 未测 | — |
| UX-08 | 详情|行内、底部、右侧切换及拖动|视口、焦点、尺寸合理 | 未测 | — |
| UX-09 | 比较|双提交与合并父提交切换|方向、基准与文件列表一致 | 未测 | — |
| UX-10 | 差异|统一、双栏、旧/新全文，滚动并选二进制|增删行正确，按需取内容，二进制不虚构文本 | 未测 | — |
| UX-11 | 工作区|同一路径选已暂存和未暂存|分别比较 HEAD/索引、索引/工作区，只读 | 未测 | — |
| UX-12 | 菜单|边缘右键，键盘移动，Esc|浮层避让、焦点返回，危险操作须确认 | 未测 | — |
| UX-13 | 设置|修改、取消、保存重开|取消无副作用，禁用不可触发，保存正确 | 未测 | — |
| UX-14 | 主题|往返切换|高亮图标、文字、浮层清楚，状态保留 | 未测 | — |
| UX-15 | 语言|中英文切换检查长标签|无关键截断，不改代码路径或重查 Git | 未测 | — |
| UX-16 | 键盘|Tab、Shift+Tab、Esc、查找、刷新、定位|焦点可见，输入框与输入法不误触 | 未测 | — |
| UX-17 | 窗口|最大化、还原、拖动分隔条|尺寸恢复，侧栏不重叠，列表可滚动 | 未测 | — |
| UX-18 | 异常|取消、读失败、重试|错误可辨，不误标已读 | 未测 | — |
| UX-19 | 并发|快速切仓、提交、文件|只有最新意图生效，忙碌可解除 | 未测 | — |
| UX-20 | 重启|保存主题布局、选择，重启同一隔离配置|偏好恢复，普通配置不能授信 | 未测 | — |

## 11 视觉及隐私 Q22

V-01：中英文、浮层、长文本、滚动、焦点、层级和遮挡逐项看图；环境不足单列。V-02：仅本轮本机合成场景应用窗口 PNG，固定编号、主题、数量、尺寸、大小上限，绑定运行和 Release 哈希；拒绝整屏、额外文件、链接、私人内容、夹具、profile 和跟踪，不执行回传内容。

## 12 性能 Q15、16

P-01：同本机环境同工具与操作序列，启动到可交互、打开到首批提交可浏览、选择到文件列表可见、首 Diff 可读、切文件到差异更新、完整刷新到元数据完成。冷启动与热缓存分组，不称冷磁盘；每场景每版每适用组至少 20 个有效样本，报告失败次数、p50、p95，不拼接版本。P-02：同分位 p50 变慢 >10% 或 p95 >20%，且该分位增量 >50 ms，同条件复测，仍超限失败；测等号、单条件与缺样本。P-03：记录滚动、输入、空闲单核 CPU、含 WebView2 的私有内存、采样窗口与数量；不设首轮硬阈值。WSL/UNC 单列。

## 13 本机安装 Q17

I-01：全新安装、文件、注册、快捷方式、实装界面可用、卸载及残留。I-02：核验 0.2.2→候选、合成配置前后比较、启动和卸载；旧包缺失受阻，不动共享运行时。

INS-01～11：干净的非提升标准用户；核对许可证、安装包、实装程序、注册与快捷方式；无驱动正式启动及系统运行时归属；偏好、信任和重启；指定 0.2.2 安装包升级与偏好字节；正常卸载、保留项重装和完整向导。已有正式 profile 不移动、不覆盖。缺少普通入口或任何适用项证明均受阻。

## 14 安全

G-01：只读前后 HEAD、refs、index、配置和工作区指纹不变，写入仅本轮夹具并比对预期。G-02：成功失败取消均按 PID、创建时间、归属回收进程，再回传白名单和必要绑定日志。

## 15 滚动基线及清理 Q19、20

R-01：模拟 A→B→C，C 未通过不得晋升；通过保留 C、B，A 和 A/B 冗余进预览。报告、必要截图、哈希、稳定版、指定回退、未决失败、共享引用受保护。R-02：收尾核实进程、独占实例退出和证据回收；仅项目 artifacts/、release/ 未跟踪材料，列路径、大小、引用、保留原因和去重空间。占用、篡改、硬链接、重解析点、未知归属和清理中断须测试，无法核实跳过。R-03：具体清单确认后重验身份，变化即停；复核保留 SHA-256 和实际空间，不按时间推断或整目录清空。

- R-04：从上一验收的宿主输入和 receipts.json 重验来源并选取下一轮对照，不从测试输出执行代码；无晋升记录才使用初始 A。验证输入或完整证明被改动时必须中止。

## 16 缺陷复测

|缺陷/关联项|失败步骤与证据|修复位置|复测构建与结果|未决影响|
|---|---|---|---|---|
|待登记|—|—|—|—|

## 17 签收

工程：L2 通过，首轮 L3 在桌面阶段失败，未签收。助手模拟体验：未测，需实操及看图。用户实际反馈：未提供，不要求重复操作。清理：已执行获准的 14 项，其余保留。发布：未授权。

## 执行记录（阶段结果，不替代最终复验）

- A-01：已用 Git 固定提交校验六项输入；A 归档 1,310 项与对象匹配。A-02 尚无同条件实际计时。
- D-02：调整前默认值测试失败，实际 desktop，预期 vue-desktop。调整后 4 项纯验证通过，包括拒绝旧选择器。
- L2 阶段工作树：40 文件 724 项 Vitest、5 项入口及轮换、4 项发行、8 项沙箱边界纯测试、6 项性能及截图纯测试、16 项 Rust 解析和诊断测试通过；类型、前端生产构建、Rust 编译/格式/Clippy 通过。期间曾发现 Badge 重复 as、控件 ref、详情展开状态和 --ux 接口失败，复测通过。含旧界面测试，不等于全部 Vue 或桌面实测。
- IPC-01 至 IPC-41：scripts/ipc-contract.mjs 经 DesktopHost 采集实际参数，src-tauri/tests/ipc/contract.rs 纯数据反序列化，66 组回包与 TS 消费验证通过，包括 CT-01 至 CT-05。原生命令真实执行仍依赖 L3。
- 许可输入变更时 --check 曾报 2 missing/different, 0 stale；生成器更新两项后重新核验 945 文件，0 个过期项删除。
- 本记录不代表沙箱启动、真实截图、安装、性能或发布通过。

- L2 加入架构测试后：41 文件 736 项 Vitest、24 项脚本纯测试、16 项 Rust 纯测试、41 条 IPC 的 66 组收发验证通过。Vue 测试报告出现两次非 props 的 scoped 属性透传警告，仍须复核。
- I-01/I-02 前置材料已补：原清单缺少 nsis.tar 和 QGitGraph_0.2.2_x64-setup.exe，最初找到的旧安装器与本地清单相符但未签名。经后续单独授权，已核对旧包的 SHA-256 与本地清单、NSIS 3.13 及锁定 CLI 的 NSIS.exe 和辅助插件散列。已单独准备两组只读输入，不等于官方整包签名。15 个离线文件的 SHA-256 和专用目录内容已复核；实际安装、升级、卸载仍待来宾验证。

- 桌面脚本：已按确认范围移除六个旧入口。标签完整注解、命名引用限定/恢复与虚拟列表详情槽位迁至 scripts/lib/ux-flow.mjs；显式审阅与设置隔离由 Vue full 覆盖，消息标记、链接和转义由 Vue 消息用例覆盖。新脚本保留真实运行待验状态。

- 最终移除后：OLD 25 个旧文件、REG 11 个原文件、旧桌面脚本 6 个，与预览逐项相符；旧入口拦截测试删除前失败、删除后通过。L2：30 个文件 539 项纯前端测试，29 项脚本检查、16 项 Rust 模型测试、66 组 IPC 通过，未出现此前 Vue 警告。目录空结果不再回退最近列表，显示取消、失败和不完整状态。
- L3 首轮 589e535b-e9ba-4336-968c-af39dd6d92ab：送测 1,308 项来源 9972e70a68b0f5aa64cef9a04c5d06ffc3f475692afa7645b159b7a388b9b14e。已回收收据 SHA-256 921ea048d4b04e9c43f6a3958f6b4157cd03875edf16c8150fb77a8e9882d5c4；两份 Release 构建、Vitest、脚本、Rust、IPC、格式及 Clippy 退出码均为 0，desktop 为 1，报告导出失败，只回收 done.json。没有截图和性能、安装证据；不晋升。已加失败类别、源文件编号和导出阶段诊断，不携带错误原文或截图目录。

- L3 复测 6e91bb78-d547-4550-a18a-957403126933：收据 9a5ed1c51e832ea2417ed02cdf48be5b9de19c24ecf0a52962a97bcda5230f80。两版构建和桌面前各环节退出码 0，desktop 退出 1，timeout:ux-flow:48:27，已触发 4 个合成截图点但没有回传。进程检查仍有 1 个未退出，拒绝导出，不按名称终止。未执行性能、安装。
- UX-05：首次打开分支选择器失败，Vue 用例先报 Missing rendered .branch-picker；移除逐属性同步侦听后用例通过，需复验真实窗口。

- L3 第三轮 76e01ea8-da96-4845-b91e-a99ac35668cc：收据 a64fbff39ed9053c0bd1329fc5065090baf2817659298f7d95c3a71ab7c7c8dc。分支选择器不再超时，来宾已生成 40 张图，但 ux-evidence:30 严格同尺寸检查失败；进程检查仍有 1 项 unclassified，未导出截图，未执行性能或安装。修订采样等待条件，不能将初始 1280×820 当作目标 1455×950。

- L3 第四轮 1771bf56-ced2-49cf-bcd6-ff885385c7b5：收据 104c754eac98aaf6d2490489c66d36d3c0223164088db791782520f945177f6e。19 个截图点后，最小化恢复后的视口未回到目标尺寸（test-vue-desktop:526）；桌面前后各有一个来宾工作目录进程。修复窗口还原后重新应用尺寸和 PowerShell 分类分支的对象上下文。没有回传截图，不宣称视觉通过。

- L3 第五轮 7225adc3-a07e-4d39-bbb5-bb8007616252：收据 6358b33eea218713a6107a603f172384b3d145287a1cfb9e5827c844e5b7f21e。desktop、performance 均返回 0，进程残留 0；安装前置检查受阻，导出失败，只有 done.json。没有指标、可复核截图和安装报告，不据退出码签收。导出入口已拆分，避免模块顶层 await 循环。

- L3 第六轮 334acf4a-9e2f-4773-9f6b-73d8142d86df：收据 d10e1077cc090dc79af93be847cf73ef8851570a298adc5242a8713c03e26152。desktop 退出 2，未能在真实补丁读取完成前观察到取消，20 个截图点，进程残留为来宾 VC 编译助手。只排除已核对过的可选助手，不终止进程。增加独立未缓存文件，只有看到实际读取、点击真实取消和得到已取消状态才认定通过。

- L3 第七轮 a63b7f80-5df6-4934-b46a-8eb30f839085：收据 d6f389f412def6b1bc70a62fedf65d64f47fb38ed8f6dfe49b0c88d670eb9bd5，51 份回传均重验哈希。候选 141cef666ee10891e17c17f00b78de7d530da5971cfaa2419fe57fb601b267cd，前端 540、脚本 216、Rust 单元 145、集成 113，双主题各 20 个正式场景通过，40 张截图已核验格式与哈希，残留 0。性能首轮仅 26 行，启动视口断言失败，未混入下一轮。已将启动时点限定为默认尺寸和预设语言主题就绪；安装未执行。

- 规则切换前已在运行的第八轮 2aed79d0-bddb-4ab3-a173-ba2b5a1a6de4 已自然退出。收据 2c7b58c061e47de67ded30bcd372b03ca70d734332d34c1aafe5ba2cf49c5376，52 份文件哈希一致、剩余进程 0。前端 540、脚本 217、Rust 单元 145、集成 113；旧版 80 行性能测量无超限，但两版空闲观测仅 14.77 / 14.68 秒，不能满足发行要求的 60 秒，不能作为新流程通过。安装在 no-signed-evergreen 处受阻，未执行安装生命周期。
- UX-11 / UX-19：第七轮 40 张原图按主题与场景逐项对照，发现未扫描时误报扫描取消、窄面板双栏标题错位；补测试复现并修复。两项定向复测通过；此前图像不证明修复后构建观感。


### 切换本机前的诊断记录（不得用于当前来源签收）

- installation 758f674c-742c-43ea-857c-b4f1b8ef32af：有注册而运行文件缺失；后续 1bf23821-c4f5-4100-9b0b-11c9de9aaa01 仍在运行时前置受阻。保留安装领域的连续失败记录，切换环境不重置。
- ux dd94f0ba-0c14-41b0-add7-519e2ab8ed64：双主题各 20 个状态，历史误报及列错位已在该专项复核；不能代替新最终轮的 40 图。
- performance 09d949f1-4739-4f51-b833-c4bd92b5ca38：各版、各冷热分组 20 条，共 80 条，未触发同条件复测；未晋升。
- 本机规则变更后，运行时检查只读；正式账户已存在配置或以提升令牌运行时，安装停在预检，不能以修改数据、测试参数或受控驱动代替普通启动。指定 0.2.2 升级样本的本地哈希不证明其 GitHub 公开状态。

### 批量移除与本地产物清单（已分别确认，仅限列出的对象）

源码预览：OLD-01 至 OLD-25 共 561977 B，前端正式入口不再导入。另有下列依赖旧实现的测试与旧桌面入口；只有在用例逐项迁移或确认已被等价覆盖后才移除原文件，无法确认则保留并标记。仅移除表中旧实现，不删除业务测试覆盖，不处理原型、历史报告或交付包。

| 旧文件 | 字节 | 交接原则 |
|---|---:|---|
| tests/action-generation.test.ts | 21364 | 对照 REG 行核对可复用断言，迁移后移除 |
| tests/app-directory.test.ts | 70248 | 对照 REG 行核对可复用断言，迁移后移除 |
| tests/app-i18n.test.ts | 37385 | 对照 REG 行核对可复用断言，迁移后移除 |
| tests/details-performance.test.ts | 39141 | 对照 REG 行核对可复用断言，迁移后移除 |
| tests/diff-navigation.test.ts | 36737 | 对照 REG 行核对可复用断言，迁移后移除 |
| tests/frontend-app-performance.test.ts | 31059 | 对照 REG 行核对可复用断言，迁移后移除 |
| tests/history-i18n.test.ts | 41339 | 对照 REG 行核对可复用断言，迁移后移除 |
| tests/i18n-dom.test.ts | 21913 | 对照 REG 行核对可复用断言，迁移后移除 |
| tests/local-changes-view.test.ts | 23297 | 对照 REG 行核对可复用断言，迁移后移除 |
| tests/repository-tree.test.ts | 35029 | 对照 REG 行核对可复用断言，迁移后移除 |
| tests/status-view.test.ts | 19294 | 对照 REG 行核对可复用断言，迁移后移除 |
| scripts/test-desktop.mjs | 6104 | 正式入口为 scripts/test-vue-desktop.mjs，先复核依赖与等价场景 |
| scripts/desktop-actions-smoke.mjs | 129 | 正式入口为 scripts/test-vue-desktop.mjs，先复核依赖与等价场景 |
| scripts/desktop-smoke.mjs | 253 | 正式入口为 scripts/test-vue-desktop.mjs，先复核依赖与等价场景 |
| scripts/desktop-session.mjs | 459 | 正式入口为 scripts/test-vue-desktop.mjs，先复核依赖与等价场景 |
| scripts/desktop-capture.mjs | 255 | 正式入口为 scripts/test-vue-desktop.mjs，先复核依赖与等价场景 |
| scripts/desktop-parity-suite.mjs | 7921 | 正式入口为 scripts/test-vue-desktop.mjs，先复核依赖与等价场景 |

本地开发中间产物：14 个，1568937 B；清单指纹 5d29eca6cafd1503601981b18a46084478a1ff09b5415329eafd445286d0cbb5。逐项均由本轮开发构建清单登记，未跟踪，文件身份、摘要、单链接及可用状态检查通过。已按本清单授权清理 14 项；前后可用空间 62528897024 / 62530490368 B，11 份保留清单 SHA-256 不变。以下是已执行的历史明细，授权不适用于新增文件。

| 文件 | 字节 | SHA-256 |
|---|---:|---|
| artifacts/checks/66db1301-26dc-4087-9c94-ea7dda680470/dist/index.html | 540 | 13a982ec4f5f50a16e1dc1af8ef2ffbd3b81db677603288210fded95a5e31fa0 |
| artifacts/checks/66db1301-26dc-4087-9c94-ea7dda680470/dist/assets/core-BUhCcD2K.js | 2695 | bd9612a6a3f9b04eb26fc2f333f1dde54b6c0796cb515b6dfbc30aac2db7d176 |
| artifacts/checks/66db1301-26dc-4087-9c94-ea7dda680470/dist/assets/event-Cs6lN1fb.js | 1407 | e60634ddbf981cc8ffb7e36960744b3c73f7f59f1f7c46d0c5798708b99772b0 |
| artifacts/checks/66db1301-26dc-4087-9c94-ea7dda680470/dist/assets/index-BT5e-CGy.css | 88836 | f60a40f519ed69274c87c1e712fa8b6068b3a8dcd583d1dcc4979b2a89cbf441 |
| artifacts/checks/66db1301-26dc-4087-9c94-ea7dda680470/dist/assets/index-BpR5dl3Y.js | 489973 | 0c19010edd5b8aa7ffe91b34cd2e162dc8f41fa69e8d02b30ed741226aa43d40 |
| artifacts/checks/66db1301-26dc-4087-9c94-ea7dda680470/dist/assets/interaction-primitives-C8EBl5ru.js | 186575 | 310619dec9778b6b26c99d77522c3f920b226a1c1716b96f2e40a2a203187d22 |
| artifacts/checks/66db1301-26dc-4087-9c94-ea7dda680470/dist/assets/window-BmBi3KOb.js | 13623 | 4a3542d71a7e188ceb5dbdbadca850c2bd452f8b7fbfc3d51c6d5564c4918cc4 |
| artifacts/checks/ecfdb109-ab50-483b-ae8d-37fdaf4c54b1/dist/index.html | 540 | 5c9c97d152788278e2ec1af3aa07534d20c9f23384881d87ad30778fefb6313f |
| artifacts/checks/ecfdb109-ab50-483b-ae8d-37fdaf4c54b1/dist/assets/core-BUhCcD2K.js | 2695 | bd9612a6a3f9b04eb26fc2f333f1dde54b6c0796cb515b6dfbc30aac2db7d176 |
| artifacts/checks/ecfdb109-ab50-483b-ae8d-37fdaf4c54b1/dist/assets/event-Cs6lN1fb.js | 1407 | e60634ddbf981cc8ffb7e36960744b3c73f7f59f1f7c46d0c5798708b99772b0 |
| artifacts/checks/ecfdb109-ab50-483b-ae8d-37fdaf4c54b1/dist/assets/index-BFrYx0NL.js | 491613 | 90906ce7c82dc119e7657e20a45c367eb429c835ff9421a38fe4b73760a9c7cb |
| artifacts/checks/ecfdb109-ab50-483b-ae8d-37fdaf4c54b1/dist/assets/index-Dd_hbkBz.css | 88835 | b2f8c551aa060cc99a585e00a0dae8add635b55018cb6a637bf7a263fb80f238 |
| artifacts/checks/ecfdb109-ab50-483b-ae8d-37fdaf4c54b1/dist/assets/interaction-primitives--qAX6gpb.js | 186575 | 67be12f7e17c3f5248301380458f0401ba142ccfd0a351596c86221e38c8cec9 |
| artifacts/checks/ecfdb109-ab50-483b-ae8d-37fdaf4c54b1/dist/assets/window-BmBi3KOb.js | 13623 | 4a3542d71a7e188ceb5dbdbadca850c2bd452f8b7fbfc3d51c6d5564c4918cc4 |

保护项：未晋升的历史沙箱运行、工具、备份、候选、报告、开发构建清单及完整 release/；来源不明、共享或异常的材料不清理。哈希或文件集合变化后原确认失效。无新基线晋升。
