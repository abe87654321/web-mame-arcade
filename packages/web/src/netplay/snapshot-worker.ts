/** Packs and uploads save states off the main thread, which has a game to run (T72). */
import { postSnapshot } from "./snapshot-post";

export interface SnapshotRequest {
  id: number;
  url: string;
  state: Uint8Array;
}

export type SnapshotResponse = { id: number; blobUrl: string } | { id: number; error: string };

const worker = self as unknown as {
  onmessage: (event: MessageEvent<SnapshotRequest>) => void;
  postMessage(message: SnapshotResponse): void;
};

worker.onmessage = ({ data: { id, url, state } }) => {
  postSnapshot(url, state).then(
    (blobUrl) => worker.postMessage({ id, blobUrl }),
    (error: unknown) =>
      worker.postMessage({ id, error: error instanceof Error ? error.message : String(error) }),
  );
};
