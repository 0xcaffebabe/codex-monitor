import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { LarkNowRead, LarkNowResult, LarkNowSession } from '../../src/types.js';
import { larkReplyForm } from './lark.js';
import type { larkCardAction, LarkActionResponse } from './lark-replies.js';
import { nowPageSize } from './now-snapshot.js';

type Event = Omit<NonNullable<ReturnType<typeof larkCardAction>>, 'updateToken'>;
type Workspace = { id: string; name: string; online: boolean; readable: boolean };
type Target = { workspaceId: string; sessionId: string };
type Row = { workspace: Workspace; session: LarkNowSession };
type Detail = Extract<LarkNowResult, { kind: 'detail' }>;
type ListView = { kind: 'list'; key: string; page: number; rows: Row[]; next: boolean };
type DetailView = {
  kind: 'detail'; key: string; row: Row; detail?: Detail; until: number; failures: number;
  form?: string; missing?: boolean; settleReads?: number;
};
type Access = {
  workspaces: () => Workspace[];
  read: (workspaceId: string, request: LarkNowRead, signal: AbortSignal) => Promise<LarkNowResult | undefined>;
  authorized: () => boolean;
  update: (id: string, card: object) => Promise<unknown>;
  submit: (target: Target, eventId: string, messageId: string, prompt: string) => Promise<LarkActionResponse>;
  publicUrl: string;
  signal: AbortSignal;
};
type Card = {
  access: Access; owner: string; chatId: string; id?: string; expires: number;
  offsets: Map<string, number>[]; view?: ListView | DetailView; rendered?: string;
  abort: AbortController; read?: AbortController; timer?: NodeJS.Timeout; job: Promise<void>;
  sending?: boolean; submitted?: string; patchFailures?: number;
  events: Set<string>; dispose: () => void;
};

const interval = 5000;
const followDuration = 15 * 60_000;
const cardLifetime = 30 * 60_000;
const formPrefix = 'monitor_now_send_';
const actions = z.object({
  now: z.enum(['detail', 'back', 'refresh', 'next', 'prev', 'compose', 'cancel']),
  key: z.uuid(),
  row: z.number().int().min(0).max(nowPageSize - 1).optional(),
}).strict();
const formValue = z.object({
  [larkReplyForm.inputName]: z.string().trim().min(1).max(larkReplyForm.maxLength),
});
const statuses: Record<LarkNowSession['status'], string> = {
  running: '运行中', waiting: '待处理', completed: '已完成', failed: '失败',
  interrupted: '已中断', idle: '空闲', stale: '状态待确认',
};
const labels = { user: '你', assistant: 'Codex', tool: '工具', plan: '计划' };
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const time = (ms: number) => ms > 0 && ms <= 8.64e15 ? clock.format(ms) : '';
const plain = (content: string) => ({ tag: 'plain_text', content });
const line = (content: string) => ({ tag: 'div', text: plain(content) });
const button = (label: string, now: z.infer<typeof actions>['now'], key: string, row?: number) => ({
  tag: 'button', text: plain(label), behaviors: [{ type: 'callback', value: { now, key, row } }],
});
const toast = (type: 'info' | 'error', content: string): LarkActionResponse => ({ toast: { type, content } });
const card = (title: string, elements: object[]) => ({
  schema: '2.0', config: { update_multi: true }, header: { title: plain(title), template: 'blue' }, body: { elements },
});
const targetOf = ({ workspace, session }: Row): Target => ({ workspaceId: workspace.id, sessionId: session.id });
const running = (status: LarkNowSession['status']) => ['running', 'waiting', 'stale'].includes(status);

function sessionLink(base: string, target: Target) {
  if (!base) return [];
  const url = new URL(base);
  url.searchParams.set('workspace', target.workspaceId);
  url.searchParams.set('session', target.sessionId);
  return [{
    tag: 'button', text: plain('打开网页版'),
    behaviors: [{ type: 'open_url', default_url: url.href }],
  }];
}

function detailCard(view: DetailView, publicUrl: string, notice?: string) {
  const { row, detail, key, form, missing } = view;
  const session = detail?.session ?? row.session;
  const elements: object[] = [
    line([row.workspace.name, session.project, missing ? '会话已不可用' : statuses[session.status],
      time(session.updatedAt)].filter(Boolean).join(' · ')),
  ];
  if (notice) elements.push(line(notice));
  if (detail) {
    if (!detail.activity.length) elements.push(line('暂无近期动态。'));
    for (const item of detail.activity)
      elements.push(line([time(item.timestamp), labels[item.kind]].filter(Boolean).join(' · ') + '\n' + item.text));
  }
  if (form) {
    elements.push({
      tag: 'form', name: 'monitor_now_form', elements: [
        {
          tag: 'input', name: larkReplyForm.inputName, placeholder: plain('输入要追加的消息'),
          input_type: 'multiline_text', max_length: larkReplyForm.maxLength, rows: 3, width: 'fill', required: true,
        },
        { tag: 'button', name: formPrefix + form, text: plain('发送到会话'), type: 'primary', form_action_type: 'submit' },
      ],
    }, button('取消追加', 'cancel', key));
  } else {
    if (!missing) elements.push(button('追加消息', 'compose', key), button('立即刷新', 'refresh', key));
    elements.push(button('返回列表', 'back', key), ...sessionLink(publicUrl, targetOf(row)));
  }
  return card(session.title || '会话详情', elements);
}

export class LarkNow {
  private cards = new Map<string, Card>();
  private commands = new Map<string, number>();
  private jobs = new Set<Promise<void>>();

  async open(event: { messageId: string; chatId: string; senderId: string }, access: Access,
    send: (payload: object) => Promise<string>) {
    const now = Date.now();
    for (const item of this.cards.values()) if (!this.active(item)) item.dispose();
    for (const [id, expiry] of this.commands) if (expiry <= now) this.commands.delete(id);
    const { messageId, senderId, chatId } = event;
    if (this.commands.has(messageId) || access.signal.aborted || !access.authorized()) return;
    if (this.jobs.size >= 32) return;
    while (this.commands.size >= 512) this.commands.delete(this.commands.keys().next().value!);
    this.commands.set(messageId, now + cardLifetime);
    this.cards.get(senderId)?.dispose();
    if (this.cards.size >= 32) this.cards.values().next().value!.dispose();
    const item: Card = {
      access, owner: senderId, chatId, expires: now + cardLifetime, offsets: [new Map()],
      abort: new AbortController(), job: Promise.resolve(), events: new Set(),
      dispose: () => {
        clearTimeout(item.timer);
        item.abort.abort();
        access.signal.removeEventListener('abort', item.dispose);
        if (this.cards.get(senderId) === item) this.cards.delete(senderId);
      },
    };
    access.signal.addEventListener('abort', item.dispose, { once: true });
    this.cards.set(senderId, item);
    await this.track(item, async () => {
      const { payload, view, offsets } = await this.list(item, 0, item.abort.signal);
      if (!this.active(item)) return;
      item.id = await send(payload);
      item.rendered = JSON.stringify(payload);
      item.view = view;
      item.offsets[1] = offsets;
    }).catch(() => {
      this.commands.delete(messageId);
      item.dispose();
    });
  }

  async handle(event: Event): Promise<LarkActionResponse | undefined> {
    const action = actions.safeParse(event.action.value).data;
    const submit = event.action.name?.startsWith(formPrefix) ? event.action.name.slice(formPrefix.length) : undefined;
    if (!action && !submit) return;
    const item = this.cards.get(event.openId);
    if (!item || item.id !== event.messageId || !this.active(item))
      return toast('error', '卡片已过期或当前账号无权操作，请重新发送 now。');
    if (item.chatId !== event.chatId) return;
    const view = item.view;
    if (!view || (action && action.key !== view.key)) return toast('error', '卡片已更新，请重试。');
    if (item.events.has(event.eventId) || item.sending) return toast('info', '请求正在处理。');
    if (item.events.size >= 128) item.events.delete(item.events.values().next().value!);
    item.events.add(event.eventId);
    if (submit && view.kind === 'detail' && view.form === submit && item.submitted !== submit) {
      const prompt = formValue.safeParse(event.action.form_value).data?.[larkReplyForm.inputName];
      if (!prompt) return toast('error', '请输入 1 至 1000 个字符的消息。');
      item.sending = true;
      try {
        const response = await item.access.submit(targetOf(view.row), event.eventId, item.id, prompt);
        if (this.active(item) && response.toast?.type !== 'error') {
          item.submitted = submit;
          const resumed = { ...this.liveView(view), settleReads: 2 };
          this.navigate(item, (signal) => this.refresh(item, resumed, signal));
        }
        return response;
      } finally {
        item.sending = false;
      }
    }
    if (!action) return toast('error', '此输入框已失效，请重新打开。');
    if (view.kind === 'list') {
      if (action.now === 'detail' && action.row !== undefined && view.rows[action.row]) {
        const row = view.rows[action.row];
        this.navigate(item, (signal) => this.refresh(item, this.liveView({
          kind: 'detail', key: randomUUID(), row, until: 0, failures: 0,
        }), signal));
      } else if (action.now === 'refresh') {
        this.navigate(item, (signal) => this.showList(item, 0, signal));
      } else if (action.now === 'next' && view.next) {
        this.navigate(item, (signal) => this.showList(item, view.page + 1, signal));
      } else if (action.now === 'prev' && view.page > 0) {
        this.navigate(item, (signal) => this.showList(item, view.page - 1, signal));
      }
    } else if (action.now === 'compose' && !view.form && !view.missing) {
      this.navigate(item, async (signal) => {
        const compose = { ...view, key: randomUUID(), form: randomUUID() };
        await this.write(item, detailCard(compose, item.access.publicUrl), compose, signal);
      });
    } else if ((action.now === 'cancel' && view.form) || (action.now === 'refresh' && !view.form)) {
      this.navigate(item, (signal) => this.refresh(item, this.liveView(view), signal));
    } else if (action.now === 'back' && !view.form) {
      this.navigate(item, (signal) => this.showList(item, 0, signal));
    }
    return toast('info', '正在更新卡片。');
  }

  private active(item: Card) {
    return !item.abort.signal.aborted && Date.now() < item.expires && item.access.authorized();
  }

  private track(item: Card, run: () => Promise<void>) {
    const job = item.job.catch(() => {}).then(run);
    item.job = job;
    this.jobs.add(job);
    void job.then(() => this.jobs.delete(job), () => this.jobs.delete(job));
    return job;
  }

  private navigate(item: Card, run: (signal: AbortSignal) => Promise<void>) {
    clearTimeout(item.timer);
    item.read?.abort();
    const controller = new AbortController();
    item.read = controller;
    const signal = AbortSignal.any([item.abort.signal, controller.signal]);
    void this.track(item, async () => {
      if (signal.aborted || !this.active(item)) return;
      await run(signal);
    }).catch(() => {
      if (signal.aborted || !this.active(item) || item.view?.kind !== 'detail' || item.view.form) return;
      this.follow(item, item.view);
    });
  }

  private async write(item: Card, payload: object, view: ListView | DetailView, signal: AbortSignal) {
    if (signal.aborted || !this.active(item) || !item.id) return false;
    const content = JSON.stringify(payload);
    if (item.rendered !== content) {
      // Keep card writes serialized even when a new click cancels the read.
      try {
        await item.access.update(item.id, payload);
        item.patchFailures = 0;
      } catch (error) {
        item.patchFailures = (item.patchFailures ?? 0) + 1;
        throw error;
      }
      item.rendered = content;
    }
    item.view = view;
    return true;
  }

  private async list(item: Card, page: number, signal: AbortSignal) {
    const offsets = new Map(item.offsets[page]);
    const rows: Row[] = [], unavailable: string[] = [];
    let remaining = 0, total = 0;
    const workspaces = item.access.workspaces();
    for (let i = 0; i < workspaces.length && !signal.aborted; i += 8) {
      const results = await Promise.all(workspaces.slice(i, i + 8).map(async (workspace) => ({
        workspace,
        result: workspace.readable ? await item.access.read(workspace.id,
          { kind: 'list', offset: offsets.get(workspace.id) ?? 0 }, signal).catch(() => undefined) : undefined,
      })));
      for (const { workspace, result } of results) {
        if (result?.kind === 'list') {
          total += result.total;
          remaining += Math.max(0, result.total - (offsets.get(workspace.id) ?? 0));
          rows.push(...result.sessions.map((session) => ({ workspace, session })));
        } else {
          const status = !workspace.online ? '离线' : workspace.readable ? '读取失败' : '请更新 Client';
          unavailable.push(workspace.name + '（' + status + '）');
        }
      }
    }
    rows.sort((a, b) => b.session.updatedAt - a.session.updatedAt);
    rows.splice(nowPageSize);
    for (const { workspace } of rows) offsets.set(workspace.id, (offsets.get(workspace.id) ?? 0) + 1);
    const key = randomUUID();
    const next = rows.length > 0 && remaining > rows.length;
    const elements: object[] = [line(rows.length ? '运行中 ' + total + ' 个 · 第 ' + (page + 1) + ' 页'
      : total ? '这一页已无会话，请刷新列表。'
      : unavailable.length ? '已同步的工作空间暂无运行中的会话。' : '暂无运行中的会话。')];
    for (const [index, { workspace, session }] of rows.entries())
      elements.push(line((session.title || '未命名会话') + '\n' + [workspace.name, session.project, time(session.updatedAt)].filter(Boolean).join(' · ')),
        button('详情', 'detail', key, index));
    if (unavailable.length) elements.push(line(unavailable.slice(0, 8).join('、') +
      (unavailable.length > 8 ? ' 等 ' + unavailable.length + ' 个工作空间' : '')));
    if (page > 0) elements.push(button('上一页', 'prev', key));
    if (next) elements.push(button('下一页', 'next', key));
    elements.push(button('刷新列表', 'refresh', key));
    const view: ListView = { kind: 'list', key, page, rows, next };
    return { payload: card('运行中的会话', elements), view, offsets };
  }

  private async showList(item: Card, page: number, signal: AbortSignal) {
    const { payload, view, offsets } = await this.list(item, page, signal);
    if (await this.write(item, payload, view, signal)) item.offsets.splice(page + 1, Infinity, offsets);
  }

  private liveView(view: DetailView): DetailView {
    return { ...view, key: randomUUID(), form: undefined, failures: 0, until: Date.now() + followDuration };
  }

  private async refresh(item: Card, view: DetailView, signal: AbortSignal) {
    const deadline = view.until;
    const { workspaceId, sessionId } = targetOf(view.row);
    const workspace = item.access.workspaces().find(({ id }) => id === workspaceId);
    const result = workspace?.readable ? await item.access.read(workspaceId, { kind: 'detail', sessionId }, signal)
      .catch(() => undefined) : undefined;
    if (signal.aborted || !this.active(item)) return;
    let notice: string | undefined;
    if (!workspace || result?.kind === 'missing') {
      view = { ...view, missing: true, until: 0 };
    } else if (result?.kind === 'detail' && result.session.id === sessionId) {
      view = { ...view, detail: result, failures: 0 };
      if (!running(result.session.status)) {
        // A delivered follow-up may start after the source reports the previous turn ended.
        if (view.settleReads) view.settleReads--;
        else view.until = 0;
      }
    } else {
      view = { ...view, failures: view.failures + 1 };
      notice = !workspace.online ? '工作空间已离线，显示上次读取的动态。'
        : !workspace.readable ? '请更新此工作空间的 Client。' : '暂时无法读取会话，显示上次读取的动态。';
    }
    if (view.until && Date.now() >= view.until) {
      view.until = 0;
      notice = [notice, '自动刷新已暂停。'].filter(Boolean).join('\n');
    }
    try {
      if (await this.write(item, detailCard(view, item.access.publicUrl, notice), view, signal) && !signal.aborted)
        this.follow(item, view);
    } catch (error) {
      if (!signal.aborted && this.active(item) && deadline > Date.now()) this.follow(item, { ...view, until: deadline });
      else throw error;
    }
  }

  private follow(item: Card, view: DetailView) {
    if (!view.until || !this.active(item)) return;
    const delay = Math.min(interval * 2 ** Math.max(view.failures, item.patchFailures ?? 0), 30_000,
      Math.max(1, view.until - Date.now()));
    item.timer = setTimeout(() => this.navigate(item, (signal) => this.refresh(item, view, signal)), delay).unref();
  }

  close() {
    for (const item of this.cards.values()) item.dispose();
    this.commands.clear();
    return Promise.allSettled(this.jobs);
  }
}
