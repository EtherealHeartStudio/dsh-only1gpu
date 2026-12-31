import { ERROR_CODES, Only1GpuError } from '../../shared/errors.js';
import { createComfyUiAdapter } from './comfyui.js';
import { createCommandAdapter } from './command.js';
import { createHttpAdapter } from './http.js';

/**
 * Adapter registry keyed by worker.type.
 */
const ADAPTER_FACTORIES = {
  comfyui: createComfyUiAdapter,
  http: createHttpAdapter,
  command: createCommandAdapter,
};

export function createWorkerAdapter(workerConfig) {
  const factory = ADAPTER_FACTORIES[workerConfig.type];
  if (!factory) {
    throw new Only1GpuError(
      ERROR_CODES.CONFIG_INVALID,
      `Unsupported worker type: ${workerConfig.type}`,
      { retryable: false },
    );
  }
  return factory(workerConfig);
}
