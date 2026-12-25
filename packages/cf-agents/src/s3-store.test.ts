import { describe, expect, it } from "vitest";
import { S3ObjectStore } from "./s3-store.js";

interface Seen {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}

function harness(respond = () => new Response("", { status: 200, headers: { etag: '"abc"' } })) {
  const seen: Seen[] = [];
  const store = new S3ObjectStore({
    bucket: "recordings",
    endpoint: "https://acct.r2.cloudflarestorage.com",
    accessKeyId: "AKID",
    secretAccessKey: "SECRET",
    fetch: (async (req: Request) => {
      const headers: Record<string, string> = {};
      req.headers.forEach((value, name) => (headers[name] = value));
      seen.push({ method: req.method, url: req.url, headers, body: await req.clone().text() });
      return respond();
    }) as typeof fetch,
  });
  return { store, seen };
}

describe("S3ObjectStore", () => {
  it("signs every request with SigV4", async () => {
    const { store, seen } = harness();
    await store.put("a/b.wav", new Uint8Array(4));
    expect(seen[0]?.headers["authorization"]).toMatch(/^AWS4-HMAC-SHA256 /);
    expect(seen[0]?.headers["x-amz-date"]).toBeDefined();
  });

  it.each([
    ["uses path-style addressing so no per-bucket DNS is required", "a/b.wav", "a/b.wav"],
    [
      "keeps slashes as path separators rather than escaping them",
      "recordings/sess id/0/user.wav",
      "recordings/sess%20id/0/user.wav",
    ],
  ])("%s", async (_name, key, path) => {
    const { store, seen } = harness();
    await store.put(key, new Uint8Array(1));
    expect(seen[0]?.url).toBe(`https://acct.r2.cloudflarestorage.com/recordings/${path}`);
  });

  it("maps storage class and metadata onto the S3 headers", async () => {
    const { store, seen } = harness();
    await store.put("k", "x", {
      contentType: "audio/wav",
      storageClass: "STANDARD_IA",
      customMetadata: { sessionId: "s1", DurationMs: "1000" },
    });
    expect(seen[0]?.headers).toMatchObject({
      "content-type": "audio/wav",
      "x-amz-storage-class": "STANDARD_IA",
      "x-amz-meta-sessionid": "s1",
      "x-amz-meta-durationms": "1000",
    });
  });

  it("parses the UploadId out of CreateMultipartUpload", async () => {
    const { store, seen } = harness(
      () => new Response("<InitiateMultipartUploadResult><UploadId>up-42</UploadId></InitiateMultipartUploadResult>"),
    );
    expect(await store.createMultipart("k", { storageClass: "STANDARD_IA" })).toBe("up-42");
    expect(seen[0]?.method).toBe("POST");
    expect(seen[0]?.url).toContain("uploads=");
    expect(seen[0]?.headers["x-amz-storage-class"]).toBe("STANDARD_IA");
  });

  it("fails loudly when CreateMultipartUpload returns no UploadId", async () => {
    const { store } = harness(() => new Response("<Error/>"));
    await expect(store.createMultipart("k")).rejects.toThrow(/no UploadId/);
  });

  it("returns the part ETag, which complete cannot be built without", async () => {
    const { store } = harness(() => new Response("", { headers: { etag: '"p1etag"' } }));
    expect(await store.uploadPart("k", "up", 1, new Uint8Array(8))).toEqual({ partNumber: 1, etag: '"p1etag"' });
  });

  it("orders parts ascending in the complete body", async () => {
    const { store, seen } = harness();
    await store.completeMultipart("k", "up", [
      { partNumber: 3, etag: '"c"' },
      { partNumber: 1, etag: '"a"' },
      { partNumber: 2, etag: '"b"' },
    ]);
    const partNumbers = [...seen[0]!.body.matchAll(/<PartNumber>(\d+)</g)].map((match) => match[1]);
    expect(partNumbers).toEqual(["1", "2", "3"]);
  });

  it("aborts with DELETE on the uploadId", async () => {
    const { store, seen } = harness();
    await store.abortMultipart("k", "up-9");
    expect(seen[0]?.method).toBe("DELETE");
    expect(seen[0]?.url).toContain("uploadId=up-9");
  });

  it("surfaces the S3 error body, not just the status", async () => {
    const { store } = harness(
      () => new Response("<Error><Code>SignatureDoesNotMatch</Code></Error>", { status: 403, statusText: "Forbidden" }),
    );
    await expect(store.put("k", "x")).rejects.toThrow(/403.*SignatureDoesNotMatch/s);
  });
});
