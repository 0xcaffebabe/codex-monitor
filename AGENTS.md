# 协作与架构约定

- 开始前阅读 `docs/architecture.md` 和 `docs/governance/progress.md`；模块所有权与保留契约见 `docs/governance/map.md`。
- 前端按 feature 协作，视图处理展示与事件，领域 hooks 处理请求/持久化/异步状态；纯模型不依赖 React、网络或存储。
- 跨端数据类型放在已有 `src` 顶层契约模块。后端不依赖 `src/features` 或 `src/app`；通用展示不反向依赖业务 feature。迁移后删除旧实现，不添加无调用方转发层。
- 先核实调用者与兼容契约。SQLite/JSONL 读取、原生/桌面 owner/显式旧 pipe、多端通知队列不是可任意合并的同义实现。
- 多 Agent 分工按不重叠文件或模块划分。跨任务修改先协调；禁止覆盖其他人的未提交改动；提交时逐批明确选择文件。
- 日常使用 `npm run check:quick`，按影响范围用 `--unit`、`--browser` 和 `--grep` 选择用例。措辞调整和定向修复按受影响范围复验。明确需要全量时运行 `npm run check`，CI 运行全量。
- 两个验证入口按 build → unit/API → browser 顺序执行，每次独立存放构建和浏览器产物。直接运行构建和浏览器套件时，同一工作区只允许一个负责人使用共享 dist/test-results/playwright-report，其他 Agent 使用约定的验证窗口。单元套件默认最多两个测试文件并行。
- 使用隔离测试 fixture；不读取私密运行数据做架构扫描，不向真实会话或通知对象发送测试消息，不为重构重启真实服务。
- 每批更新治理进度/任务池；新增关键边界记录决策并纳入机器检查。明确记录通过的范围、基线失败和未验证的平台。
