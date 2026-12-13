import { expect, test } from './monitor.js';

test('settings tabs preserve drafts and support keyboard navigation', async ({ page, signedIn: _signedIn }, info) => {
  const entry = page.getByRole('button', { name: '设置与访问管理', exact: true });
  await entry.click();
  const settings = page.getByRole('dialog', { name: '设置与访问管理', exact: true });
  const tabs = settings.getByRole('tablist');
  const main = tabs.getByRole('tab', { name: 'Main Node', exact: true });
  const relay = tabs.getByRole('tab', { name: 'Sub2API', exact: true });
  const accounts = tabs.getByRole('tab', { name: '访问账户', exact: true });
  const panel = settings.getByRole('tabpanel');
  const name = settings.getByLabel('端点名称', { exact: true });
  const address = settings.getByLabel('Sub2API 站点地址', { exact: true });
  const adminKey = settings.getByLabel('管理员 Key', { exact: true });

  await expect(settings).toHaveCSS('width', '840px');
  await expect(tabs.getByRole('tab')).toHaveText([
    'Main Node',
    'Sub2API',
    '飞书 / Lark 通知',
    'MCP',
    '本机数据源',
    '已授权设备',
    '修改密码',
    '访问账户',
  ]);
  await expect(main).toBeFocused();
  await expect(main).toHaveAttribute('aria-selected', 'true');
  await expect(panel).toHaveAccessibleName('Main Node');
  const screenshot = info.outputPath('settings-desktop.png');
  await settings.screenshot({ path: screenshot, animations: 'disabled' });
  await info.attach('settings-desktop', { path: screenshot, contentType: 'image/png' });

  await page.keyboard.press('ArrowRight');
  await expect(relay).toBeFocused();
  await expect(relay).toHaveAttribute('aria-selected', 'true');
  await expect(panel).toHaveAccessibleName('Sub2API');
  await expect(panel).toHaveAttribute('id', (await relay.getAttribute('aria-controls'))!);
  await page.keyboard.press('Tab');
  await expect(panel).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(name).toBeFocused();
  await name.fill('unsaved-endpoint');
  await page.keyboard.press('Tab');
  await expect(address).toBeFocused();
  await address.fill('https://relay.example.test');
  await adminKey.fill('unsaved-key');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(relay).toBeFocused();

  await page.keyboard.press('End');
  await expect(accounts).toBeFocused();
  await expect(panel).toHaveAccessibleName('访问账户');
  await expect(address).toBeHidden();
  await page.keyboard.press('ArrowRight');
  await expect(main).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(accounts).toBeFocused();
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowRight');
  await expect(name).toHaveValue('unsaved-endpoint');
  await expect(address).toHaveValue('https://relay.example.test');
  await expect(adminKey).toHaveValue('unsaved-key');

  await page.keyboard.press('Escape');
  await expect(settings).toBeHidden();
  await expect(entry).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(main).toBeFocused();
  await expect(panel).toHaveAccessibleName('Main Node');
  await relay.click();
  await expect(address).toHaveValue('');
  await expect(adminKey).toHaveValue('');
  await settings.getByRole('button', { name: '完成', exact: true }).click();
  await expect(settings).toBeHidden();
});

test('an administrator can copy an agent prompt with the current MCP token', async ({
  signedIn,
  context,
  monitor,
}) => {
  const { browserPage } = signedIn;
  const entry = browserPage.getByRole('button', { name: '设置与访问管理', exact: true });
  const mcpTab = browserPage.getByRole('tab', { name: 'MCP', exact: true });
  await entry.click();
  await mcpTab.click();
  const mcp = browserPage.getByRole('region', { name: /^MCP / });
  const token = mcp.getByRole('textbox', { name: 'MCP token', exact: true });
  const prompt = mcp.getByRole('textbox', { name: 'Agent 配置提示词', exact: true });
  const copyPrompt = mcp.getByRole('button', { name: '复制提示词', exact: true });
  await expect(mcp.getByRole('heading')).toContainText('未启用');
  await expect(copyPrompt).toHaveCount(0);
  await mcp.getByRole('button', { name: '生成 token', exact: true }).click();
  await expect(token).toHaveValue(/^cm_mcp_[A-Za-z0-9_-]{43}$/);
  const first = await token.inputValue();
  const firstPrompt = await prompt.inputValue();
  expect(firstPrompt).toContain('Streamable HTTP');
  expect(firstPrompt).toContain(`url = "${monitor.url}/mcp"`);
  expect(firstPrompt).toContain(`Authorization = "Bearer ${first}"`);
  await browserPage.getByRole('tab', { name: 'Main Node', exact: true }).click();
  await mcpTab.click();
  await expect(token).toHaveValue(first);
  await expect(prompt).toHaveValue(firstPrompt);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await copyPrompt.click();
  await expect
    .poll(() => browserPage.evaluate(() => navigator.clipboard.readText()))
    .toBe(firstPrompt);

  await browserPage.reload();
  await entry.click();
  await mcpTab.click();
  await expect(mcp.getByRole('heading')).toContainText('已启用');
  await expect(token).toHaveCount(0);
  await expect(prompt).toHaveCount(0);
  await expect(copyPrompt).toHaveCount(0);
  await mcp.getByRole('button', { name: '重新生成 token', exact: true }).click();
  await expect(token).toHaveValue(/^cm_mcp_[A-Za-z0-9_-]{43}$/);
  const second = await token.inputValue();
  expect(second).not.toBe(first);
  const secondPrompt = await prompt.inputValue();
  expect(secondPrompt).toContain(`Authorization = "Bearer ${second}"`);
  expect(secondPrompt).not.toContain(first);
  await copyPrompt.click();
  await expect
    .poll(() => browserPage.evaluate(() => navigator.clipboard.readText()))
    .toBe(secondPrompt);
  await mcp.getByRole('button', { name: '撤销 token', exact: true }).click();
  await expect(mcp.getByRole('heading')).toContainText('未启用');
  await expect(token).toHaveCount(0);
  await expect(prompt).toHaveCount(0);
  await expect(copyPrompt).toHaveCount(0);
});

test('first-time setup, password login, remembered device and logout use the real account API', async ({
  app,
  monitor,
}) => {
  const { account, browserPage } = app;
  const mainNode = browserPage.getByRole('heading', { name: 'Main Node 任务台', exact: true });
  await account.setUpOwner(monitor.setupKey, monitor.credentials);
  await expect(browserPage).toHaveURL('/main-code');
  await expect(mainNode).toBeVisible();
  await account.logOut();
  await expect(account.signInHeading).toBeVisible();

  await browserPage.goto('/login');
  await expect(account.signInHeading).toBeVisible();
  await account.logIn({ ...monitor.credentials, password: 'incorrect' });
  await expect(account.loginError).toContainText('用户名或密码错误');
  await expect(browserPage).toHaveURL('/login');
  await expect(account.rememberDevice).toBeChecked();
  const loginResponse = browserPage.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/auth/login' && response.ok(),
  );
  await account.logIn(monitor.credentials);
  const { token } = (await (await loginResponse).json()) as { token: string };
  await expect(browserPage).toHaveURL('/main-code');
  await expect(mainNode).toBeVisible();
  await browserPage.reload();
  await expect(mainNode).toBeVisible();

  const otherTab = await app.newTab();
  await otherTab.browserPage.goto('/');
  await expect(otherTab.browserPage).toHaveURL('/main-code');
  await expect(otherTab.browserPage.getByRole('heading', { name: 'Main Node 任务台' })).toBeVisible();
  await account.logOut();
  await expect(account.signInHeading).toBeVisible();
  const revoked = await browserPage.request.get('/api/auth/me', {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(revoked.status()).toBe(401);
  await otherTab.browserPage.reload();
  await expect(otherTab.account.signInHeading).toBeVisible();
});

test('notification settings persist private recipients without refilling the secret', async ({
  signedIn,
  local,
}) => {
  const { browserPage } = signedIn;
  const entry = browserPage.getByRole('button', { name: '设置与访问管理', exact: true });
  const notificationsTab = browserPage.getByRole('tab', { name: '飞书 / Lark 通知', exact: true });
  const settings = browserPage.getByRole('region', { name: '飞书 / Lark 通知' });
  await entry.click();
  await notificationsTab.click();
  await settings.getByLabel('应用平台').selectOption('feishu');
  await settings.getByLabel('App ID', { exact: true }).fill('cli_e2e');
  await settings.getByLabel('App Secret', { exact: true }).fill('test-app-secret');
  await settings.getByLabel('私聊接收人的 Open ID').fill('ou_owner，ou_operator');
  const targets = settings.getByRole('group', { name: 'Lark 新建会话目标' });
  const defaultHint = targets.getByText('未指定项目时使用 Main Node 设置中的工作空间和项目。');
  await expect(defaultHint).toBeVisible();
  await targets.getByRole('combobox', { name: '工作空间', exact: true }).selectOption(local.id);
  await targets.getByRole('combobox', { name: '项目', exact: true }).selectOption({ index: 1 });
  await targets.getByLabel('简称', { exact: true }).fill('w');
  await targets.getByRole('button', { name: '添加目标' }).click();
  await targets.getByLabel('简称', { exact: true }).fill('m');
  await targets.getByRole('button', { name: '添加目标' }).click();
  await expect(targets.getByRole('combobox', { name: '默认目标', exact: true })).toHaveCount(0);
  await browserPage.getByRole('tab', { name: '修改密码', exact: true }).click();
  await notificationsTab.click();
  await expect(settings.getByLabel('App Secret', { exact: true })).toHaveValue('test-app-secret');
  await expect(targets.getByRole('button', { name: '移除简称 w' })).toBeVisible();
  await expect(targets.getByRole('button', { name: '移除简称 m' })).toBeVisible();
  const save = settings.getByRole('button', { name: '保存通知配置' });
  const sendTest = settings.getByRole('button', { name: '发送测试通知' });
  await expect(sendTest).toBeDisabled();
  await save.click();
  await expect(sendTest).toBeEnabled();
  await browserPage.reload();
  await entry.click();
  await notificationsTab.click();
  await expect(settings.getByLabel('应用平台')).toHaveValue('feishu');
  await expect(settings.getByLabel('App ID', { exact: true })).toHaveValue('cli_e2e');
  await expect(settings.getByLabel('私聊接收人的 Open ID')).toHaveValue('ou_owner, ou_operator');
  await expect(settings.getByLabel('App Secret', { exact: true })).toHaveValue('');
  await expect(defaultHint).toBeVisible();
  await expect(targets.getByRole('button', { name: '移除简称 w' })).toBeVisible();
  await expect(targets.getByRole('button', { name: '移除简称 m' })).toBeVisible();
  await expect(sendTest).toBeEnabled();
  await settings.getByLabel('私聊接收人的 Open ID').fill('');
  await expect(sendTest).toBeDisabled();
});
