export interface UploadedPart {
  readonly partNumber: number;
  readonly etag: string;
}

export interface ObjectPutOptions {
  readonly contentType?: string;
  readonly storageClass?: string;
  readonly customMetadata?: Record<string, string>;
}

export interface ObjectStore {
  put(key: string, body: Uint8Array | string, options?: ObjectPutOptions): Promise<void>;
  createMultipart(key: string, options?: ObjectPutOptions): Promise<string>;
  uploadPart(key: string, uploadId: string, partNumber: number, body: Uint8Array): Promise<UploadedPart>;
  completeMultipart(key: string, uploadId: string, parts: readonly UploadedPart[]): Promise<void>;
  abortMultipart(key: string, uploadId: string): Promise<void>;
}
