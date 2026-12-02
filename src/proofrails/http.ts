/**
 * Bounded response reading for ProofRails traffic.
 *
 * Every body this module reads comes from a remote service, so none of them is
 * read without a ceiling.
 */

/**
 * Read a response body, stopping at `limit`.
 *
 * `response.arrayBuffer()` buffers whatever the server chooses to send, so a
 * `Content-Length` header is not a bound. It is a claim, and a chunked
 * response makes no claim at all. Streaming and counting is the only bound that
 * holds.
 */
export async function readBoundedBody(
  response: Response,
  limit: number,
  label = 'Response',
): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (declared > limit) {
    throw new Error(`${label} declares ${declared} bytes, above the ${limit} byte limit`);
  }

  const body = response.body;
  if (!body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > limit) {
      throw new Error(`${label} exceeded the ${limit} byte download limit`);
    }
    return buffer;
  }

  const chunks: Buffer[] = [];
  let total = 0;
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        throw new Error(`${label} exceeded the ${limit} byte download limit`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks);
}

/** Read and parse a JSON body of at most `limit` bytes. */
export async function readBoundedJson<T>(
  response: Response,
  limit: number,
  label = 'Response',
): Promise<T> {
  const bytes = await readBoundedBody(response, limit, label);
  return JSON.parse(bytes.toString('utf8')) as T;
}

/** Read at most `limit` bytes of a body as text, for error messages. Never throws. */
export async function readBoundedText(response: Response, limit: number): Promise<string> {
  try {
    return (await readBoundedBody(response, limit)).toString('utf8');
  } catch {
    return '';
  }
}
