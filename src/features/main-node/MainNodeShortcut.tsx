import { Network } from 'lucide-react';
import { mainNodePath } from '../../workspace-scope';

export function MainNodeShortcut() {
  return (
    <a className="main-node-shortcut" href={mainNodePath} aria-label="打开 Main Node 任务台">
      <Network size={15} aria-hidden="true" />
      Main Node
    </a>
  );
}
