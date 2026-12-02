/** Read-only view of plugins and Skills discovered in a user-selected local folder. */
export interface LocalPluginSkill {
  /** Stable opaque key; the renderer must pass this value back without constructing paths. */
  key: string;
  name: string;
  relativePath: string;
}

export interface LocalPluginEntry {
  id: 'freevideo' | 'chat-marks-control' | 'vscode' | 'sublime';
  name: string;
  kind: 'mcp' | 'editor-extension';
  available: boolean;
  skills: LocalPluginSkill[];
}

export interface LocalPluginsSnapshot {
  directory: string | null;
  status: 'unconfigured' | 'ready' | 'unavailable';
  plugins: LocalPluginEntry[];
  skills: LocalPluginSkill[];
  /** True if the bounded scanner found more Skills than it returned. */
  skillsTruncated: boolean;
}
