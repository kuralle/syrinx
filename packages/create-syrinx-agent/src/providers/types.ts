export interface EnvKeySpec {
  readonly key: string;
  readonly required: boolean;
  readonly note?: string;
}

export interface StageProvider {
  readonly packageName: string;
  readonly packageVersion: string;
  readonly importFrom?: string;
  readonly className: string;
  readonly envKeys: readonly EnvKeySpec[];
  readonly usesSocketFactory: boolean;
  readonly configFields: (envRef: (key: string) => string) => readonly string[];
}

export interface ReasonerProviderEmission {
  readonly packageName: string;
  readonly packageVersion: string;
  readonly extraPackages: Readonly<Record<string, string>>;
  readonly envKeys: readonly EnvKeySpec[];
  readonly importLines: readonly string[];
  readonly moduleLines?: (envRef: (key: string) => string) => readonly string[];
  readonly preludeLines: (envRef: (key: string) => string) => readonly string[];
  readonly reasonerExpr: string;
  readonly workerHost?: WorkerHostEmission;
}

export interface WorkerHostEmission {
  readonly extraPackages: Readonly<Record<string, string>>;
  readonly importLines: readonly string[];
  readonly classLines: readonly string[];
  readonly className: string;
  readonly reasonerExpr: string;
}

export interface RealtimeProviderEmission {
  readonly packageName: string;
  readonly packageVersion: string;
  readonly envKeys: readonly EnvKeySpec[];
  readonly importLines: readonly string[];
  readonly adapterExpr: (envRef: (key: string) => string, socketFactoryIdent: string) => string;
}

export interface SidecarPluginEmission {
  readonly packageName: string;
  readonly packageVersion: string;
  readonly className: string;
}
