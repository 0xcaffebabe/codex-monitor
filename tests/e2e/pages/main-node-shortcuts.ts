import { expect, type Page, type TestInfo } from '@playwright/test';
import { projectId } from '../../control-fixture.js';

const actions = {
  workspaces: ['工作空间', '管理工作空间', '关闭工作空间管理'],
  usage: ['用量统计', '用量统计', '关闭用量统计'],
  create: ['新建会话', '新建会话', '关闭新建会话'],
  history: ['继续历史会话', '继续历史会话', '关闭继续历史会话'],
} as const;
type Action = keyof typeof actions;

export class MainNodeShortcutsPage {
  readonly heading;
  readonly toolbar;
  readonly startMainSession;

  constructor(private readonly page: Page) {
    this.heading = page.getByRole('heading', { name: 'Main Node 任务台' });
    this.toolbar = page.getByRole('group', { name: '全局快捷操作' });
    this.startMainSession = page.getByRole('link', { name: '新建主会话', exact: true });
  }

  trigger(action: Action) {
    return (action === 'create' ? this.page : this.toolbar).getByRole('button', {
      name: actions[action][0],
      exact: true,
    });
  }

  async openMainSession() {
    await this.trigger('create').click();
    await this.startMainSession.click();
  }

  async openProjectSession() {
    await this.trigger('create').click();
    await this.page.getByRole('button', { name: '选择项目新建', exact: true }).click();
  }

  dialog(action: Action) {
    return this.page.getByRole('dialog', { name: actions[action][1], exact: true });
  }

  closeButton(action: Action) {
    return this.dialog(action).getByRole('button', { name: actions[action][2], exact: true });
  }

  async setMainProject(workspaceId: string) {
    await this.page.getByRole('button', { name: '配置工作空间和项目' }).click();
    const settings = this.page.getByRole('region', { name: 'Main Node 配置' });
    await settings.getByLabel('Main Node 工作空间').selectOption(workspaceId);
    await settings.getByLabel('Main Node 项目').selectOption(projectId);
    await settings.getByRole('button', { name: '保存 Main Node' }).click();
    await expect(
      this.page.getByRole('status').filter({ hasText: '已保存 Main Node 配置' }),
    ).toBeVisible();
    await this.page.getByTitle('关闭设置').click();
  }

  async screenshot(info: TestInfo, name: string) {
    const file = info.outputPath(name + '.png');
    await this.page.screenshot({ path: file, animations: 'disabled' });
    await info.attach(name, { path: file, contentType: 'image/png' });
  }
}
