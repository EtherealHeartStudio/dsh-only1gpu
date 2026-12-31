import { registerOnly1GpuPlugin } from './src/plugin/index.js';

export const name = 'only1gpu';
export const inject = ['tools'];

export function apply(ctx, config = {}) {
  registerOnly1GpuPlugin(ctx, config);
}
