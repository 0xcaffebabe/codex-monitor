# 浏览器 E2E

## 日常验证与全量回归

```bash
npm ci
npx playwright install chromium
npm run check:quick
npm run check:quick -- --unit tests/project-memory.test.ts --browser tests/e2e/main-node-overview-create.mobile.spec.ts --grep '320px'
npm run check
npm run check -- --workers=1
```

两个入口依次执行生产构建（含架构和 TypeScript 检查）、单元／接口和 Chromium。快速入口默认运行项目记忆索引单测、加密 Client 网关接口和带 `@quick` 标签的桌面及窄屏创建用例。浏览器用例会从隔离会话记录核对首条用户消息。

`--unit` 可重复，用所选测试文件替换默认单元／接口用例。`--browser` 可重复，按 Playwright 文件路径匹配用例。`--grep` 按标题或标签筛选，可与 `--browser` 组合。只传一个测试层的筛选时，另一个测试层仍按默认范围运行。指定 Codex CLI 0.174.0 的绝对路径作为 `MONITOR_TEST_CODEX_CLI`，并在单元范围中包含 `tests/main-node-child-permissions.test.ts`，可验证原生 App Server 向本地模型替身交付的完整首条消息。

每次运行在系统临时目录生成独立构建、`test-results` 和 `playwright-report`。macOS 上使用 `/private/tmp` 以满足原生接口测试的套接字路径长度要求。运行开头打印目录，结束时清理构建并保留浏览器结果。可用 `npx playwright show-report <临时目录>/playwright-report` 查看报告。

本地 Chromium 按用例分配给最多 4 个 worker，两个入口都接受 `--workers`。GitHub Actions 在 PR、推送 `main` 和手动触发时，用 Ubuntu 24.04、Node 24 执行构建、全量单元／接口和全量 Chromium。CI 用 2 个 worker 按文件并行，失败时保留 HTML 报告、trace 和截图 7 天。

## 直接运行 Playwright

全新 Linux 环境使用 `npx playwright install --with-deps chromium` 安装浏览器。已有构建时可直接运行 `npm run test:e2e -- --project=desktop` 等 Playwright 命令，也可用 `--repeat-each=3` 重复指定用例。直接运行默认读取 `dist/public`，可通过 `MONITOR_BUILD_DIR` 选择现有隔离构建。无需预先启动服务。

每条用例启动自己的 Server、SQLite/JSONL 数据、临时项目和至少一个真实 Client，监听 `127.0.0.1` 的系统分配端口。Server 读取本轮构建的静态页面，通过真实加密 WebSocket 访问 Client，并以 SSE 向浏览器推送更新。Codex 桌面操作和飞书/Lark 推送使用测试替身，浏览器只向 fixture 的回环地址发请求。报告中的登录数据、密钥和会话由测试生成。

| 测试层 | 覆盖范围 |
| --- | --- |
| Chromium 桌面 | 首次设置、密码登录和会话撤销；归档历史和 Markdown 安全；新建会话和显式审批；跨标签页消息推送、Client 断线恢复；相同会话 ID 的工作空间间草稿、记录和发送隔离 |
| Chromium 手机尺寸 | 触屏进入会话、返回列表和横向溢出检查；不等同于 iOS Safari |
| `npm test` | 协议握手、授权和回执、日志解析、附件和图片预览、通知、项目文件、Git、PTY 和用量等细粒度回归 |
| 真机验证 | macOS 桌面鉴权、原生 owner 控制、iOS Safari Wake Lock／安全区、Windows 原生终端等平台行为 |

旧浏览器套件中的多档尺寸、微交互及各种模拟响应不再逐条运行。新增 E2E 优先覆盖需要浏览器和真实传输共同验证的行为；以可见状态或真实事件推进，不用固定延时，也不拦截本应用的 API 来制造成功响应。

`tests/e2e/pages/` 按账户、工作空间、会话详情和新建会话划分 Page Object。将定位器和页面操作放在对应对象中，用例保留用户旅程、预期断言和传输层验证；服务与数据准备集中在 `tests/e2e/monitor.ts`。
