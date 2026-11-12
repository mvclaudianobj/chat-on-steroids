/** Safe renderer metadata: no model downloads and no Node or Electron dependencies. */
export const RECOMMENDED_MODEL='qwen2.5-coder:7b-instruct-q4_K_M';
export const RECOMMENDED_ORIGIN='https://registry.ollama.com/library/qwen2.5-coder';
export const RECOMMENDED_LICENSE='Apache-2.0';
export const RECOMMENDED_BYTES=4_680_000_000;
export const REQUIRED_FREE_BYTES=RECOMMENDED_BYTES+1024**3;
export const OFFICIAL_DIGEST_PREFIX='dae161e27b0e';
export type PullProgress={stage:'idle'|'downloading'|'verifying'|'testing'|'completed'|'cancelled'|'error';completed:number;total:number;speedBytesPerSecond:number;digest:string|null;message:string|null};
export type DownloadConsent={model:string;origin:string;license:string;sizeBytes:number;confirmed:true};
