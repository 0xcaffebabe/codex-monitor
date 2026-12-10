import type { MainNodeExecutionBinding } from '../../control-types';

export function executionDeliveryLabel(binding: MainNodeExecutionBinding | undefined) {
  if (!binding || binding.state === 'turn') return;
  if (binding.delivery === 'queued') return '消息排队中';
  if (binding.delivery === 'unconfirmed') return '投递待确认';
}
