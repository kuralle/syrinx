import { AwsClient } from "aws4fetch";

import type { ObjectPutOptions, ObjectStore, UploadedPart } from "./object-store.js";

export interface S3StoreOptions {
  readonly bucket: string;
  readonly endpoint: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly region?: string;
  readonly forcePathStyle?: boolean;
  readonly fetch?: typeof fetch;
}

function asBody(body: Uint8Array | string): BodyInit {
  if (typeof body === "string") return body;
  return body.slice().buffer as ArrayBuffer;
}

function xmlField(xml: string, tag: string): string | null {
  const m = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml);
  return m?.[1] ?? null;
}

function xmlEscape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export class S3ObjectStore implements ObjectStore {
  readonly #aws: AwsClient;
  readonly #fetch: typeof fetch;

  constructor(private readonly opts: S3StoreOptions) {
    this.#aws = new AwsClient({
      accessKeyId: opts.accessKeyId,
      secretAccessKey: opts.secretAccessKey,
      region: opts.region ?? "auto",
      service: "s3",
    });
    this.#fetch = opts.fetch ?? fetch;
  }

  #url(key: string, query?: Record<string, string>): string {
    const base = this.opts.endpoint.replace(/\/+$/, "");
    const pathStyle = this.opts.forcePathStyle !== false;
    const encodedKey = key.split("/").map(encodeURIComponent).join("/");
    const url = new URL(pathStyle ? `${base}/${this.opts.bucket}/${encodedKey}` : `${base}/${encodedKey}`);
    for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, v);
    return url.toString();
  }

  #headers(options?: ObjectPutOptions): Record<string, string> {
    const h: Record<string, string> = {};
    if (options?.contentType) h["content-type"] = options.contentType;
    if (options?.storageClass) h["x-amz-storage-class"] = options.storageClass;
    for (const [k, v] of Object.entries(options?.customMetadata ?? {})) {
      h[`x-amz-meta-${k.toLowerCase()}`] = v;
    }
    return h;
  }

  async #send(url: string, init: RequestInit, what: string): Promise<Response> {
    const signed = await this.#aws.sign(url, init);
    const res = await this.#fetch(signed);
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`S3 ${what} failed: ${String(res.status)} ${res.statusText} ${body.slice(0, 300)}`);
    }
    return res;
  }

  async put(key: string, body: Uint8Array | string, options?: ObjectPutOptions): Promise<void> {
    await this.#send(
      this.#url(key),
      { method: "PUT", body: asBody(body), headers: this.#headers(options) },
      `PUT ${key}`,
    );
  }

  async createMultipart(key: string, options?: ObjectPutOptions): Promise<string> {
    const res = await this.#send(
      this.#url(key, { uploads: "" }),
      { method: "POST", headers: this.#headers(options) },
      `CreateMultipartUpload ${key}`,
    );
    const uploadId = xmlField(await res.text(), "UploadId");
    if (!uploadId) throw new Error(`S3 CreateMultipartUpload ${key}: response carried no UploadId`);
    return uploadId;
  }

  async uploadPart(key: string, uploadId: string, partNumber: number, body: Uint8Array): Promise<UploadedPart> {
    const res = await this.#send(
      this.#url(key, { partNumber: String(partNumber), uploadId }),
      { method: "PUT", body: asBody(body) },
      `UploadPart ${String(partNumber)} of ${key}`,
    );
    const etag = res.headers.get("etag");
    if (!etag) throw new Error(`S3 UploadPart ${String(partNumber)} of ${key}: no ETag returned`);
    return { partNumber, etag };
  }

  async completeMultipart(key: string, uploadId: string, parts: readonly UploadedPart[]): Promise<void> {
    const ordered = [...parts].sort((a, b) => a.partNumber - b.partNumber);
    const xml =
      `<CompleteMultipartUpload>${ordered
        .map((p) => `<Part><PartNumber>${String(p.partNumber)}</PartNumber><ETag>${xmlEscape(p.etag)}</ETag></Part>`)
        .join("")}</CompleteMultipartUpload>`;
    await this.#send(
      this.#url(key, { uploadId }),
      { method: "POST", body: xml, headers: { "content-type": "application/xml" } },
      `CompleteMultipartUpload ${key}`,
    );
  }

  async abortMultipart(key: string, uploadId: string): Promise<void> {
    await this.#send(this.#url(key, { uploadId }), { method: "DELETE" }, `AbortMultipartUpload ${key}`);
  }
}
