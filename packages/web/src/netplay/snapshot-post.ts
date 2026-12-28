/**
 * Pack a save state and hand it to the relay (T72). States are up to 19 MB but
 * mostly empty or repeated memory, so packed they are a small fraction of that.
 */
import { gzip } from "../core/gzip";

export async function postSnapshot(url: string, state: Uint8Array): Promise<string> {
  const body = await gzip(state);
  const response = await fetch(url, { method: "POST", body: body as unknown as BodyInit });
  if (!response.ok) {
    throw new Error(
      `snapshot upload failed: ${response.status} ${await response.text()} (${body.length} bytes)`,
    );
  }
  return ((await response.json()) as { url: string }).url;
}
