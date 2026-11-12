/** Official, pinned model metadata. Listing a model never grants permission to pull it. */
export type LocalLlmRole = 'general' | 'reviewer' | 'programmer' | 'operator' | 'reasoning';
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
  /** Exact Ollama registry *manifest* SHA-256 (the /api/tags digest). */
  sha256: string | null;
  /** Immutable model blob SHA-256, independent of the manifest digest. */
  weightSha256?: string;
  /** Exact, versioned Ollama tag. Missing means the model cannot be pulled here. */
  ollamaName?: string;
  /** Exact reviewed manifest layers size. Disk admission adds a safety reserve. */
  pullBytes?: number;
  /** Display-only use guidance; performance must be measured locally. */
  suitability?: string;
  integrityBlocked: boolean;
}

export const LOCAL_LLM_MODELS: readonly LocalLlmModel[] = [
  { id: 'bonsai-2-27b', role: 'reviewer', label: 'Bonsai 2 27B', engine: 'PrismML llama.cpp', quantization: 'PTQ1_0',
    weightBytes: 5_950_000_000, source: 'https://huggingface.co/prism-ml/Ternary-Bonsai-2-27B-gguf', license: 'Apache-2.0', sha256: null, integrityBlocked: false },
  { id: 'qwen2.5-coder-7b', role: 'programmer', label: 'Qwen2.5-Coder 7B', engine: 'Ollama', quantization: 'Q4_K_M',
    weightBytes: 4_680_000_000, source: 'https://ollama.com/library/qwen2.5-coder:7b-instruct-q4_K_M', license: 'Apache-2.0',
    ollamaName: 'qwen2.5-coder:7b-instruct-q4_K_M', pullBytes: 4_683_087_074,
    sha256: 'dae161e27b0e90dd1856c8bb3209201fd6736d8eb66298e75ed87571486f4364',
    weightSha256: '60e05f2100071479f596b964f89f510f057ce397ea22f2833a0cfe029bfc2463',
    suitability: 'Code completion and lightweight assistance; large codebases need stronger models.', integrityBlocked: false },
  { id: 'bitnet-2b4t', role: 'operator', label: 'BitNet b1.58 2B4T', engine: 'bitnet.cpp CPU', quantization: 'I2_S',
    weightBytes: 1_190_000_000, source: 'https://huggingface.co/microsoft/bitnet-b1.58-2B-4T', license: 'MIT', sha256: null, integrityBlocked: true },
  { id: 'gpt-oss-20b', role: 'reasoning', label: 'gpt-oss-20b', engine: 'llama.cpp CUDA/CPU', quantization: 'MXFP4',
    weightBytes: 12_110_000_000, source: 'https://huggingface.co/ggml-org/gpt-oss-20b-GGUF', license: 'Apache-2.0', sha256: null, integrityBlocked: false },
  { id: 'qwen3-8b', role: 'general', label: 'Qwen3 8B', engine: 'Ollama', quantization: 'Q4_K_M',
    weightBytes: 5_225_374_496, source: 'https://ollama.com/library/qwen3:8b-q4_K_M', license: 'Apache-2.0',
    ollamaName: 'qwen3:8b-q4_K_M', pullBytes: 5_225_387_677,
    sha256: '500a1f067a9f782620b40bee6f7b0c89e17ae61f686b92c24933e4ca4b2b8b41',
    weightSha256: 'a3de86cd1c132c822487ededd47a324c50491393e6565cd14bafa40d0b8e686f',
    suitability: 'General conversation, summarization and classification at modest context sizes.', integrityBlocked: false },
  { id: 'deepseek-r1-7b', role: 'reasoning', label: 'DeepSeek-R1 Distill Qwen 7B', engine: 'Ollama', quantization: 'Q4_K_M',
    weightBytes: 4_683_073_184, source: 'https://ollama.com/library/deepseek-r1:7b-qwen-distill-q4_K_M', license: 'MIT',
    ollamaName: 'deepseek-r1:7b-qwen-distill-q4_K_M', pullBytes: 4_683_074_953,
    sha256: '755ced02ce7befdb13b7ca74e1e4d08cddba4986afdb63a480f2c93d3140383f',
    weightSha256: '96c415656d377afbff962f6cdb2394ab092ccbcbaab4b82525bc4ca800fe8a49',
    suitability: 'Light reasoning experiments; do not rely on it for complex verification.', integrityBlocked: false },
  { id: 'smollm2-1.7b', role: 'operator', label: 'SmolLM2 1.7B', engine: 'Ollama', quantization: 'Q4_K_M',
    weightBytes: 1_055_606_784, source: 'https://ollama.com/library/smollm2:1.7b-instruct-q4_K_M', license: 'Apache-2.0',
    ollamaName: 'smollm2:1.7b-instruct-q4_K_M', pullBytes: 1_055_622_854,
    sha256: '8ea75f835db9a9b29bb19d2740ea8217e3027e687e5f66b42fd44ff9cbaa4cb9',
    weightSha256: 'decd2598bc2c8ed08c19adc3c8fdd461ee19ed5708679d1c54ef54a5a30d4f33',
    suitability: 'Short classification and extraction; not a reliable autonomous tool operator.', integrityBlocked: false }
];

/** Only exact reviewed Ollama tags may enter the native-consent download path. */
export function localLlmDownloadableModel(modelName: string): LocalLlmModel | null {
  return LOCAL_LLM_MODELS.find(model => model.ollamaName === modelName &&
    model.integrityBlocked === false && typeof model.sha256 === 'string' &&
    /^[a-f0-9]{64}$/.test(model.sha256) &&
    typeof model.weightSha256 === 'string' && /^[a-f0-9]{64}$/.test(model.weightSha256) &&
    typeof model.pullBytes === 'number' && model.pullBytes > 0) ?? null;
}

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
  /** Reviewed for the optional native-consent Ollama download path. */
  downloadable: boolean;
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
  if (model.id === 'bitnet-2b4t') return hardware.ramAvailableBytes >= 4 * GIB ? 'cpu' : 'insufficient';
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
      ...model, fit: localLlmFit(model, hardware),
      downloadable: model.ollamaName ? localLlmDownloadableModel(model.ollamaName) !== null : false,
      tokensPerSecond: null, downloaded: false
    }))
  };
}
