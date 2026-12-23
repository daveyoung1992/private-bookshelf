import type { ComponentType } from 'react';
import { Blocks } from 'lucide-react';
import type { PluginApi } from './apiReaderPlugins';

export type PluginPanelProps = { api: PluginApi; selection?: string };
export type ReaderPlugin = {
  id: string;
  label: string;
  actions: readonly ('toolbar' | 'selection')[];
  selection: boolean;
  routes: readonly string[];
  toolbarLabel?: string;
  Icon: ComponentType<{ size?: number }>;
  Panel: ComponentType<PluginPanelProps>;
};

export function readerPlugin(
  metadata: Omit<ReaderPlugin, 'Icon' | 'Panel'>,
  panel: { default: ReaderPlugin['Panel']; Icon?: ReaderPlugin['Icon']; toolbarLabel?: string },
): ReaderPlugin {
  return { ...metadata, toolbarLabel: panel.toolbarLabel, Icon: panel.Icon ?? Blocks, Panel: panel.default };
}
