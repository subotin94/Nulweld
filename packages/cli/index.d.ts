/**
 * TypeScript declarations for `@nulweld/cli` programmatic API (`packages/cli/nulweld.mjs`).
 * Zero external dependencies.
 */

export type InitTemplate = 'fullstack' | 'frontend' | 'backend' | 'empty';
export type RenderMode = 'ssr' | 'spa' | 'api-only';
export type GeneratorKind = 'app' | 'lib' | 'resource';
export type AppType = 'frontend' | 'backend' | 'fullstack';
export type LibRuntime = 'isomorphic' | 'browser' | 'node';
export type ProjectType = 'application' | 'library';
export type GraphFormat = 'text' | 'json' | 'mermaid' | 'html';
export type AiAgentTarget = 'universal' | 'claude' | 'cursor' | 'copilot';
export type AiAgentTargetInput = 'all' | AiAgentTarget | string | readonly string[];

export interface ImportSpecifierMatch {
  specifier: string;
  start: number;
  end: number;
  quote: string;
  line: number;
  kind: 'static' | 'side-effect' | 're-export' | 'dynamic' | 'require';
  typeOnly?: boolean;
  inlineTypeOnly?: boolean;
  rewritable?: boolean;
}

export interface PortAvailabilityResult {
  ok: boolean;
  code: string | null;
  error?: Error;
}

export interface DevTargetSpec {
  target: string;
  port: number | undefined;
}

export interface StartBackendServerOptions {
  entry: string;
  projectName?: string | null;
  watch?: boolean;
  managedWatch?: boolean;
  managedByDev?: boolean;
  port?: number;
  host?: string;
  decorators?: boolean | 'auto';
  cwd?: string;
  workspaceRoot?: string | null;
  env?: Record<string, string> | null;
  stdio?: 'inherit' | 'pipe' | 'ignore' | unknown[];
  prefixer?: unknown;
  verbose?: boolean;
  silent?: boolean;
  waitForReady?: boolean;
  readyTimeoutMs?: number;
  onRestarting?: (info: { projectName: string; reason: string }) => void | Promise<void>;
  onRestarted?: (info: { projectName: string; reason: string; durationMs: number; restartCount: number }) => void | Promise<void>;
  onCrash?: (info: { projectName: string; code: number | null; signal: string | null; stderr: string }) => void;
}

export interface BackendServerHandle {
  entry: string;
  entryDir: string;
  projectName: string;
  port: number;
  host: string;
  url: string;
  watch: boolean;
  decorators: boolean;
  nodeArgs: string[];
  getChild(): unknown;
  getRestartCount(): number;
  getLastErrorOutput(): string;
  setVerbose(next: boolean): void;
  restart(reason?: string, options?: { waitForReady?: boolean }): Promise<{ ok: boolean; durationMs: number }>;
  close(): Promise<void>;
}

export interface StartDevServerOptions {
  dir?: string;
  projectName?: string | null;
  port?: number;
  host?: string;
  allowedHosts?: string[] | string;
  proxy?: string | null;
  api?: string | null;
  apiPort?: number;
  apiProjectName?: string | null;
  decorators?: boolean | 'auto';
  ssr?: boolean;
  apiEnv?: Record<string, string> | null;
  apiStdio?: 'inherit' | 'pipe' | 'ignore' | unknown[];
  workspaceRoot?: string | null;
  managedWatch?: boolean;
  prefixer?: unknown;
  verbose?: boolean;
  silent?: boolean;
}

export interface DevServerHandle {
  server: unknown;
  url: string;
  port: number;
  host: string;
  appDir: string;
  packagesDir: string;
  libsDir: string;
  projectName: string;
  ssr: boolean;
  apiServer: BackendServerHandle | null;
  backendRef: BackendServerHandle | null;
  apiUrl: string | null;
  apiPort: number | null;
  npmInfo: Record<string, unknown>;
  watcher: WorkspaceWatcherHandle | null;
  broadcastReload(changedFile?: string, meta?: Record<string, unknown>): void;
  broadcastCss(files?: string[], meta?: Record<string, unknown>): void;
  broadcastError(structuredError: Record<string, unknown>): void;
  broadcastClearError(clearedFiles?: string[] | null): void;
  hasActiveErrors(): boolean;
  getClientCount(): number;
  getScssDepMap(): Map<string, Set<string>>;
  getEffectiveResolveImports(): Record<string, string>;
  webPathForDiskFile(absPath: string): string | null;
  recordScssDeps(entryAbs: string, deps: string[]): void;
  invalidateFile(absPath: string): void;
  primeCompiledCache(
    absPath: string,
    entry: {
      kind: 'tsx' | 'ts' | 'scss';
      mtimeNs: bigint;
      size: bigint;
      code: string;
      dependencies?: string[];
      depSnapshots?: Array<{ path: string; mtimeNs: bigint; size: bigint }> | null;
    },
  ): boolean;
  refreshWorkspace(nextWorkspace?: Workspace | null): void;
  getCacheStats(): { size: number; hits: number; misses: number; notModified: number };
  setVerbose(next: boolean): void;
  close(): Promise<void>;
}

export interface CreateWorkspaceWatcherOptions {
  workspaceRoot?: string;
  frontends?: DevServerHandle[];
  backends?: BackendServerHandle[];
  debounceMs?: number;
  maxWaitMs?: number | null;
  logger?: unknown;
  prefixer?: unknown;
  silent?: boolean;
  verbose?: boolean;
  onGraphRefresh?: (info: { workspace: Workspace | null; graph: ProjectGraph | null }) => void;
  onEvent?: (event: Record<string, unknown>) => void;
}

export interface WorkspaceWatcherHandle {
  start(): WorkspaceWatcherHandle;
  close(): void;
  refreshGraph(): { workspace: Workspace | null; graph: ProjectGraph | null };
  recordScssDependencies(entryAbs: string, deps: string[]): void;
  computeAffected(absFiles: string[]): {
    isGlobalConfig: boolean;
    ownerProjects: string[];
    affectedProjects: string[];
    affectedBackends: BackendServerHandle[];
    affectedFrontends: DevServerHandle[];
  };
  handleFiles(files: string[]): Promise<void>;
  triggerReloadAll(reason?: string): Promise<void>;
  triggerRestartBackends(reason?: string): Promise<Array<{ backend: BackendServerHandle; ok: boolean; error?: unknown }>>;
  getWorkspace(): Workspace | null;
  getGraph(): ProjectGraph | null;
  getStats(): {
    reloadCount: number;
    lastChanged: { files: string[]; at: string; owners: string[] } | null;
    watchedDirs: number;
    projectCount: number;
  };
}

export interface StartWorkspaceDevOptions {
  targets?: Array<string | DevTargetSpec>;
  all?: boolean;
  host?: string;
  allowedHosts?: string[] | string;
  port?: number;
  apiPort?: number;
  proxy?: string | null;
  api?: string | null;
  ssr?: boolean;
  decorators?: boolean | 'auto';
  verbose?: boolean;
  silent?: boolean;
  interactive?: boolean;
  cwd?: string;
  workspaceRoot?: string | null;
  onEvent?: (event: Record<string, unknown>) => void;
  onQuit?: () => void;
}

export interface WorkspaceDevHandle {
  frontends: DevServerHandle[];
  backends: BackendServerHandle[];
  skipped: Array<{ name: string; kind: 'frontend' | 'backend'; port: number; reason: string }>;
  watcher: WorkspaceWatcherHandle;
  url: string | null;
  port: number | null;
  apiUrl: string | null;
  apiPort: number | null;
  reloadAll(): Promise<void>;
  restartBackends(): Promise<Array<{ backend: BackendServerHandle; ok: boolean; error?: unknown }>>;
  getStatus(): Record<string, unknown>;
  close(): Promise<void>;
}

export interface AttachInteractiveShortcutsOptions {
  onReload?: () => void;
  onRestart?: () => void;
  onOpen?: () => void;
  onClear?: () => void;
  onGraph?: () => void;
  onToggleVerbose?: () => void;
  onHelp?: () => void;
  onQuit?: () => void;
  stdin?: unknown;
}

export interface CompileServerProjectOptions {
  entry: string;
  outDir: string;
  packagesDir?: string | null;
  workspaceRoot?: string | null;
  onlyCode?: boolean;
  silent?: boolean;
}

export interface CompileServerProjectResult {
  outDir: string;
  entry: string;
  entryRel: string;
  files: Array<{ original: string; output: string; bytes: number; decorated: boolean }>;
  totalBytes: number;
}

export interface BuildProjectOptions {
  dir?: string;
  out?: string;
  api?: string | null;
  ssrEntry?: string | null;
  minify?: boolean;
  workspaceRoot?: string | null;
  silent?: boolean;
  externals?: string | string[];
}

export interface BuildProjectResult {
  outDir: string;
  clientOutDir: string;
  manifest: Record<string, string>;
  prodImports: Record<string, string>;
  files: Array<{ original: string; output: string; bytes: number; gzipBytes: number }>;
  totalBytes: number;
  gzipBytes: number;
  serverBuild: CompileServerProjectResult | null;
  ssrManifestPath: string | null;
}

export interface AddPackageOptions {
  source: string;
  as: string;
  dir?: string;
  silent?: boolean;
  maxBytes?: number;
  maxRedirects?: number;
  integrity?: string | null;
  allowPrivateNetwork?: boolean;
  lookupFn?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  ca?: string | Buffer | Array<string | Buffer>;
}

export interface AddPackageResult {
  specifier: string;
  vendorDir: string;
  entry: string;
  lockEntry: {
    source: string;
    vendorDir: string;
    entry: string;
    installedAt: string;
    integrity: string;
    files: Record<string, string>;
  };
  resolveJsonPath: string;
  lockPath: string;
}

export interface DbGenerateOptions {
  name: string;
  config?: string | null;
  fromDb?: boolean;
  out?: string | null;
  snapshot?: string | null;
  format?: 'ts' | 'js' | 'mjs';
  cwd?: string;
  workspaceRoot?: string | null;
  silent?: boolean;
}

export interface DbMigrateOptions {
  config?: string | null;
  to?: string;
  cwd?: string;
  workspaceRoot?: string | null;
  silent?: boolean;
}

export interface DbRevertOptions {
  config?: string | null;
  steps?: number | string;
  cwd?: string;
  workspaceRoot?: string | null;
  silent?: boolean;
}

export interface DbStatusOptions {
  config?: string | null;
  cwd?: string;
  workspaceRoot?: string | null;
  silent?: boolean;
}

export interface DbSeedOptions {
  name?: string | null;
  config?: string | null;
  cwd?: string;
  workspaceRoot?: string | null;
  silent?: boolean;
}

export interface AuditViolation {
  type: string;
  file: string;
  line?: number;
  field?: string;
  script?: string;
  specifier?: string;
  message: string;
  hint?: string;
  [key: string]: unknown;
}

export interface AuditProjectOptions {
  dir?: string;
  silent?: boolean;
  json?: boolean;
  workspace?: Workspace | null;
  graph?: ProjectGraph | null;
  projectName?: string | null;
  allowNulweldNpm?: boolean;
}

export interface AuditProjectResult {
  ok: boolean;
  violations: AuditViolation[];
  filesScanned: number;
  manifestsChecked: number;
}

export interface InitProjectOptions {
  dir: string;
  template?: InitTemplate;
  preset?: InitTemplate;
  render?: RenderMode;
  name?: string;
  scope?: string;
  ai?: boolean;
  agents?: AiAgentTargetInput;
  mcp?: boolean;
  strictZeroDep?: boolean;
  npm?: boolean;
  force?: boolean;
  silent?: boolean;
}

export interface InitProjectResult {
  dir: string;
  name: string;
  scope: string;
  template: InitTemplate;
  preset: InitTemplate;
  render: RenderMode;
  projects: Array<{ name: string; projectType: ProjectType; runtime: LibRuntime; rootRel: string; importPath?: string }>;
  files: string[];
}

export interface PromptInitOptions {
  dir?: string;
  template?: string;
  preset?: string;
  render?: string;
  name?: string;
  scope?: string;
  force?: boolean;
  input?: unknown;
  output?: unknown;
}

export interface GenerateProjectOptions {
  generator: GeneratorKind;
  name: string;
  appType?: AppType;
  render?: RenderMode;
  runtime?: LibRuntime;
  scope?: string | null;
  importPath?: string | null;
  project?: string | null;
  shared?: string | null;
  port?: number;
  apiPort?: number;
  dir?: string;
  dryRun?: boolean;
  force?: boolean;
  silent?: boolean;
}

export interface BuildResourceFilesOptions {
  resourceName: string;
  targetProject: Pick<WorkspaceProject, 'name' | 'rootRel'>;
  sharedLib?: Pick<WorkspaceProject, 'name' | 'rootRel' | 'importPath'> | null;
}

export interface BuildResourceFilesResult {
  files: Record<string, string>;
  slug: string;
  pascal: string;
  baseDir: string;
}

export interface BuildConsumerAiFilesOptions {
  pkgName?: string;
  scope?: string;
  preset?: InitTemplate;
  renderMode?: RenderMode;
  projects?: Array<{
    name: string;
    projectType: ProjectType | string;
    runtime: LibRuntime | string;
    rootRel: string;
    importPath?: string | null;
  }>;
  agents?: AiAgentTargetInput;
  targets?: AiAgentTargetInput;
  includeMcp?: boolean;
  strictZeroDep?: boolean;
}

export interface InitConsumerAiOptions {
  dir?: string;
  agents?: AiAgentTargetInput;
  targets?: AiAgentTargetInput;
  force?: boolean;
  includeMcp?: boolean;
  strictZeroDep?: boolean;
  silent?: boolean;
}

export interface InitConsumerAiResult {
  rootDir: string;
  preset: InitTemplate;
  renderMode: RenderMode;
  agents: AiAgentTarget[];
  written: string[];
  skipped: string[];
}

export interface McpHandlerOptions {
  cwd?: string;
  allowWrite?: boolean;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  annotations?: Record<string, unknown>;
  inputSchema: Record<string, unknown>;
}

export interface McpHandler {
  handleMessage(message: Record<string, unknown>): Promise<Record<string, unknown> | null>;
  callTool(name: string, args?: Record<string, unknown>): Promise<Record<string, unknown>>;
  tools: McpToolDefinition[];
}

export interface McpReadableStream {
  on(event: string, listener: (...args: any[]) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
  pause?: () => unknown;
  resume?: () => unknown;
}

export interface McpWritableStream {
  write(chunk: string | Uint8Array): unknown;
  on?(event: string, listener: (...args: any[]) => void): unknown;
  off?(event: string, listener: (...args: any[]) => void): unknown;
}

export interface StartMcpServerOptions extends McpHandlerOptions {
  input?: McpReadableStream;
  output?: McpWritableStream;
}

export interface McpServerHandle {
  handler: McpHandler;
  close(): void;
}

export interface WorkspaceProject {
  name: string;
  projectType: ProjectType;
  runtime: LibRuntime;
  rootDir: string;
  rootRel: string;
  sourceRootDir: string;
  sourceRootRel: string;
  importPath: string | null;
  entry: string | null;
  tags: string[];
  ssr: { project: string; entry: string; entryAbs?: string } | null;
  targets: Record<string, { executor?: string; options?: Record<string, unknown>; [key: string]: unknown }>;
  isOfficialPackage?: boolean;
}

export interface Workspace {
  isWorkspace: boolean;
  rootDir: string;
  appsDir: string;
  libsDir: string;
  packagesDir: string;
  distDir: string;
  scope: string;
  layout: { appsDir: string; libsDir: string; packagesDir: string; distDir: string };
  cache: { enabled: boolean; dir: string; cacheableTargets: string[] };
  affected: { defaultBase: string };
  targetDefaults: Record<string, Record<string, unknown>>;
  boundaries: { enforce: boolean; rules: Array<Record<string, unknown>> };
  projects: Record<string, WorkspaceProject>;
  projectList: WorkspaceProject[];
  libsByImportPath: Record<string, WorkspaceProject>;
  browserLibImports: Record<string, string>;
  allLibImports: Record<string, string>;
}

export interface WorkspaceLibImportsResult {
  browserImports: Record<string, string>;
  allLibImports: Record<string, string>;
  libsByImportPath: Record<string, WorkspaceProject>;
}

export interface ProjectGraphNode {
  name: string;
  projectType: ProjectType;
  runtime: LibRuntime;
  rootRel: string;
  tags: string[];
  importPath: string | null;
  targets: string[];
}

export interface ProjectGraphEdge {
  source: string;
  target: string;
  type: string;
}

export interface ProjectImportEdge {
  source: string;
  target: string;
  file: string;
  line: number;
  specifier: string;
  resolvedPath: string | null;
  viaImportPath: boolean;
  typeOnly: boolean;
  kind: string;
}

export interface ProjectGraph {
  nodes: Record<string, ProjectGraphNode>;
  dependencies: Record<string, Set<string>>;
  dependents: Record<string, Set<string>>;
  edges: ProjectGraphEdge[];
  importEdges: ProjectImportEdge[];
}

export interface TaskGraphNode {
  id: string;
  projectName: string;
  targetName: string;
  project: WorkspaceProject;
  target: Record<string, unknown>;
  deps: Set<string>;
}

export interface ChangedFilesResult {
  isGitRepo: boolean;
  fallbackAll: boolean;
  base: string | null;
  head: string;
  files: string[];
  warning: string | null;
}

export interface AffectedProjectsResult extends ChangedFilesResult {
  affectsAll: boolean;
  touchedProjects: string[];
  affectedProjects: string[];
}

export interface BoundaryCheckResult {
  ok: boolean;
  violations: AuditViolation[];
}

export interface RunTestsOptions {
  root?: string;
  filter?: string | null;
}

export interface RunTestsResult {
  status: number;
  files: string[];
}

export declare const VALID_INIT_TEMPLATES: readonly InitTemplate[];
export declare const VALID_INIT_PRESETS: readonly InitTemplate[];
export declare const VALID_RENDER_MODES: readonly RenderMode[];
export declare const VALID_GENERATORS: readonly GeneratorKind[];
export declare const VALID_APP_TYPES: readonly AppType[];
export declare const VALID_LIB_RUNTIMES: readonly LibRuntime[];
export declare const VALID_AI_TARGETS: readonly AiAgentTarget[];

export declare function hasUnsafeRawPath(rawUrl: string, options?: { allowColon?: boolean }): boolean;
export declare function resolveSafePath(rootDir: string, rawUrlPath: string): string | null;
export declare function extractImportSpecifiers(source: string): ImportSpecifierMatch[];
export declare function checkPortAvailable(host?: string, port?: number): Promise<PortAvailabilityResult>;
export declare function shouldShowBackendLogLine(line: string, options?: { verbose?: boolean }): boolean;
export declare function attachInteractiveShortcuts(options?: AttachInteractiveShortcutsOptions): () => void;
export declare function createWorkspaceWatcher(options?: CreateWorkspaceWatcherOptions): WorkspaceWatcherHandle;
export declare function parseDevTargetSpec(raw: string): DevTargetSpec;
export declare function startWorkspaceDev(options?: StartWorkspaceDevOptions): Promise<WorkspaceDevHandle>;
export declare function startBackendServer(options: StartBackendServerOptions): Promise<BackendServerHandle>;
export declare function startDevServer(options?: StartDevServerOptions): Promise<DevServerHandle>;
export declare function compileServerProject(options: CompileServerProjectOptions): Promise<CompileServerProjectResult>;
export declare function buildProject(options?: BuildProjectOptions): Promise<BuildProjectResult>;
export declare function addPackage(options: AddPackageOptions): Promise<AddPackageResult>;
export declare function dbGenerate(options: DbGenerateOptions): Promise<Record<string, unknown>>;
export declare function dbMigrate(options?: DbMigrateOptions): Promise<Record<string, unknown>>;
export declare function dbRevert(options?: DbRevertOptions): Promise<Record<string, unknown>>;
export declare function dbStatus(options?: DbStatusOptions): Promise<Record<string, unknown>>;
export declare function dbSeed(options?: DbSeedOptions): Promise<Record<string, unknown>>;
export declare function isNodeAllowedFile(relPath: string, ext: string): boolean;
export declare function auditProject(options?: AuditProjectOptions): AuditProjectResult;
export declare function initProject(options: InitProjectOptions): Promise<InitProjectResult>;
export declare function promptInitOptions(options?: PromptInitOptions): Promise<InitProjectOptions>;
export declare function generateProject(options: GenerateProjectOptions): Promise<Record<string, unknown>>;
export declare function buildResourceFiles(options: BuildResourceFilesOptions): BuildResourceFilesResult;
export declare function buildConsumerAiFiles(options?: BuildConsumerAiFilesOptions): Record<string, string>;
export declare function initConsumerAi(options?: InitConsumerAiOptions): InitConsumerAiResult;
export declare function normalizeAiTargets(raw?: AiAgentTargetInput): AiAgentTarget[];
export declare function createNulweldMcpHandler(options?: McpHandlerOptions): McpHandler;
export declare function startMcpServer(options?: StartMcpServerOptions): McpServerHandle;
export declare function loadWorkspace(startDir?: string, options?: { rootDir?: string }): Workspace;
export declare function hasWorkspaceConfig(rootDir: string): boolean;
export declare function buildWorkspaceLibImports(workspace: Workspace | null): WorkspaceLibImportsResult;
export declare function resolveWorkspaceLibSpecifier(
  workspace: Workspace | null,
  specifier: string
): { project: WorkspaceProject; diskPath: string; subPath?: string } | null;
export declare function isBrowserAccessibleLibFile(workspace: Workspace, absFilePath: string): boolean;
export declare function resolveProjectOrDir(
  workspace: Workspace,
  targetArg: string,
  cwd?: string
): { kind: 'project'; project: WorkspaceProject; dir: string } | { kind: 'dir'; project: null; dir: string };
export declare function findOwningProject(workspace: Workspace, filePath: string): WorkspaceProject | null;
export declare function resolveProjectTarget(
  workspace: Workspace,
  projectName: string,
  targetName: string
): { project: WorkspaceProject; target: Record<string, unknown> };
export declare function buildProjectGraph(workspace: Workspace): ProjectGraph;
export declare function topoSortProjects(
  graph: ProjectGraph,
  projectNames?: string[] | null,
  opts?: { allowCycles?: boolean }
): string[];
export declare function buildTaskGraph(
  workspace: Workspace,
  graph: ProjectGraph,
  rootTasks: Array<{ projectName: string; targetName: string }>
): Map<string, TaskGraphNode>;
export declare function formatProjectGraph(
  graph: ProjectGraph,
  format?: GraphFormat,
  options?: { colors?: boolean }
): string;
export declare function checkWorkspaceBoundaries(
  workspace: Workspace,
  options?: { graph?: ProjectGraph | null; projects?: string[] | null }
): BoundaryCheckResult;
export declare function isNodeAllowedByWorkspace(
  workspace: Workspace | null,
  absFilePath: string,
  relPath: string,
  ext: string
): boolean | null;
export declare function isTokenEnforcedByWorkspace(
  workspace: Workspace | null,
  absFilePath: string,
  relPath: string
): boolean | null;
export declare function computeTaskHash(
  workspace: Workspace,
  graph: ProjectGraph,
  opts: {
    projectName: string;
    targetName: string;
    target?: Record<string, unknown>;
    cliOptions?: Record<string, unknown>;
  }
): string;
export declare function resetCache(
  workspace: Workspace,
  options?: { silent?: boolean }
): { cleared: boolean; cacheDir: string };
export declare function getChangedFiles(
  workspaceRoot: string,
  options?: {
    base?: string | null;
    head?: string;
    files?: string[] | null;
    explicitBase?: boolean;
    explicitHead?: boolean;
  }
): ChangedFilesResult;
export declare function computeAffectedProjects(
  workspace: Workspace,
  graph: ProjectGraph,
  options?: { base?: string | null; head?: string; files?: string[] | null }
): AffectedProjectsResult;
export declare function runTarget(options: Record<string, unknown>): Promise<Record<string, unknown>>;
export declare function runMany(options: Record<string, unknown>): Promise<Record<string, unknown>>;
export declare function runAffected(options: Record<string, unknown>): Promise<Record<string, unknown>>;
export declare function discoverProjectTestFiles(workspace: Workspace, project: WorkspaceProject): string[];
export declare function runTests(options?: RunTestsOptions): RunTestsResult;
