/** LLM Chat Marks, slice 1: catalog only. No engine, download or permission is granted here. */
export type LocalLlmRole = 'reviewer' | 'programmer' | 'operator' | 'reasoning';
export type LocalLlmFit = 'gpu' | 'hybrid' | 'cpu' | 'insufficient' | 'unknown';

export interface LocalLlmModel {
  id: string;
  role: LocalLlmRole;
  label: string;
  engine: string;
  quantization: string;
  weightBytes: number;
  source: string;
  license: 'Apache-2.0' | 'MIT';
  /** An exact upstream artifact digest is required for future opt-in installation. */
  sha256: null;
  integrityBlocked: boolean;
}

export const LOCAL_LLM_MODELS: readonly LocalLlmModel[] = [
  { id: 'bonsai-2-27b', role: 'reviewer', label: 'Bonsai 2 27B', engine: 'PrismML llama.cpp', quantization: 'PTQ1_0',
    weightBytes: 5_950_000_000, source: 'https://huggingface.co/prism-ml/Ternary-Bonsai-2-27B-gguf', license: 'Apache-2.0', sha256: null, integrityBlocked: false },
  { id: 'qwen2.5-coder-7b', role: 'programmer', label: 'Qwen2.5-Coder 7B', engine: 'llama.cpp CUDA', quantization: 'Q4_K_M',
    weightBytes: 4_680_000_000, source: 'https://huggingface.co/Qwen/Qwen2.5-Coder-7B-Instruct-GGUF', license: 'Apache-2.0', sha256: null, integrityBlocked: false },
  { id: 'bitnet-2b4t', role: 'operator', label: 'BitNet b1.58 2B4T', engine: 'bitnet.cpp CPU', quantization: 'I2_S',
    weightBytes: 1_190_000_000, source: 'https://huggingface.co/microsoft/bitnet-b1.58-2B-4T', license: 'MIT', sha256: null, integrityBlocked: true },
  { id: 'gpt-oss-20b', role: 'reasoning', label: 'gpt-oss-20b', engine: 'llama.cpp CUDA/CPU', quantization: 'MXFP4',
    weightBytes: 12_110_000_000, source: 'https://huggingface.co/ggml-org/gpt-oss-20b-GGUF', license: 'Apache-2.0', sha256: null, integrityBlocked: false }
];

export interface LocalLlmHardware {
  platform: string;
  cpuModel: string;
  cpuThreads: number;
  ramTotalBytes: number;
  ramAvailableBytes: number;
  gpuName: string | null;
  vramTotalBytes: number | null;
  vramFreeBytes: number | null;
  gpuError: 'not_found' | 'unavailable' | null;
}

export interface LocalLlmModelView extends LocalLlmModel {
  fit: LocalLlmFit;
  /** Not a performance measurement. Slice 1 never starts an engine. */
  tokensPerSecond: null;
  downloaded: false;
}

export interface LocalLlmStatus {
  enabled: false;
  running: false;
  apiListening: false;
  /** An actual listen address is available only after a later, approved launch. */
  apiAddress: null;
  installationAllowed: false;
  hardware: LocalLlmHardware;
  models: LocalLlmModelView[];
}

const GIB = 1024 ** 3;
/** Conservative *initial* admission estimate, not an OOM guarantee. */
export function localLlmFit(model: LocalLlmModel, hardware: LocalLlmHardware): LocalLlmFit {
  if (model.integrityBlocked) return 'insufficient';
  if (model.role === 'operator') return hardware.ramAvailableBytes >= 4 * GIB ? 'cpu' : 'insufficient';
  if (hardware.vramFreeBytes === null) return 'unknown';
  // Reserve one GiB beyond model weights for KV/compute/UI. A real launch must
  // independently recheck memory and its actual context before allocating.
  const gpuBudget = Math.max(0, hardware.vramFreeBytes - GIB);
  if (model.weightBytes <= gpuBudget) return 'gpu';
  const cpuShare = Math.max(0, model.weightBytes - gpuBudget);
  return hardware.ramAvailableBytes >= cpuShare + 3 * GIB ? 'hybrid' : 'insufficient';
}

export function localLlmStatus(hardware: LocalLlmHardware): LocalLlmStatus {
  return {
    enabled: false, running: false, apiListening: false, apiAddress: null,
    installationAllowed: false, hardware,
    models: LOCAL_LLM_MODELS.map(model => ({
      ...model, fit: localLlmFit(model, hardware), tokensPerSecond: null, downloaded: false
    }))
  };
}
