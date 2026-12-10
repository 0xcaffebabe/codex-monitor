import type { MainNodeExecutionBinding, MainNodeExecutionDelivery } from '../../control-types';

const labels: Record<MainNodeExecutionDelivery, string> = {
  queued: '消息排队中',
  unconfirmed: '投递待确认',
  'turn-unconfirmed': '已投递，轮次未确认',
};

export function executionBindingLabel(binding: MainNodeExecutionBinding | undefined) {
  if (!binding) return;
  if (binding.state === 'turn') return binding.activity ? undefined : '轮次同步中';
  if (binding.delivery) return labels[binding.delivery];
  return binding.state === 'historical' ? '历史关联' : '轮次同步中';
}
